import {
  AccessDenied,
  type ApiErrorClass,
  type ApiErrorCode,
  OperationInProgress,
  OperationParametersInvalid,
  OperationRefused,
  OperationUnknown,
  PluginNotRunning,
  PluginOperationFailed,
  Unavailable,
} from "@usine/api/errors";
import { apiError } from "@usine/api/messages";
import { OperatorApi } from "@usine/api/operator";
import type { OperationCallPayload, PluginOperationView } from "@usine/api/operations";
import type { Permission } from "@usine/core/access";
import { Message } from "@usine/core/message";
import type { OperationName } from "@usine/core/plugin";
import { coreOperationEndpoint } from "@usine/orchestrator/operator/core-operations";
import {
  loadedOperations,
  type OperationCallRefused,
  PluginOperations,
} from "@usine/orchestrator/plugins/operations";
import type { OperationCaller, OperationDescriptor } from "@usine/plugin/operation";
import { Effect, Option, Schema } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { ceilingAdmits, listsPluginOperation } from "../auth/model.ts";
import {
  RequestMember,
  RequestOperations,
  RequestPluginOperations,
  RequestToken,
} from "../auth/request.ts";

/** Returns `access.denied` for `reason`, naming `operation`, which needs `permission`. */
const denied = (
  reason: AccessDenied["data"]["reason"],
  permission: Permission,
  operation: string,
) => apiError(AccessDenied, { reason, permission, operation, scope: "any", project: "" });

/**
 * Checks that the request's device token may call `descriptor`. A session stands for the member.
 * For an operation of the core, a token without an operation ceiling stands for the member too,
 * and a token with a ceiling needs the ID of its typed endpoint in the ceiling, such as
 * `operator.retry`, so that one entry admits or refuses the same action through both doors. For a
 * plugin's operation, every device token needs the operation's name in its list of plugin
 * operations, which is empty by default.
 */
const admitCeiling = Effect.fn("Http.admitOperationCeiling")(function* (
  descriptor: OperationDescriptor,
) {
  const { name, permission } = descriptor;
  const endpoint = coreOperationEndpoint(name);
  if (Option.isSome(endpoint)) {
    const ceiling = yield* RequestOperations;
    if (Option.isNone(ceiling)) return;
    const typed = `operator.${endpoint.value}`;
    if (ceilingAdmits(ceiling, typed)) return;
    yield* Effect.logWarning("Operation refused by the token's operation ceiling", {
      operation: name,
      endpoint: typed,
    });
    return yield* denied("token_ceiling", permission, typed);
  }
  const listed = yield* RequestPluginOperations;
  if (listsPluginOperation(listed, name)) return;
  yield* Effect.logWarning("Operation refused: the token doesn't list the plugin's operation", {
    operation: name,
  });
  return yield* denied("token_ceiling", permission, name);
});

/** The member and the device token that call the operation; a credential without a member is refused. */
const requestCaller = Effect.fn("Http.operationCaller")(function* (operation: OperationName) {
  const member = yield* RequestMember;
  if (Option.isNone(member)) {
    yield* Effect.logWarning("Operation refused for a credential without a member", {
      operation,
    });
    return yield* denied("member_required", "read", operation);
  }
  const token = yield* RequestToken;
  return {
    login: member.value.login,
    token: Option.map(
      Option.filter(token, ({ kind }) => kind === "device"),
      ({ name }) => name,
    ),
  } satisfies OperationCaller;
});

/** Fails with the API error `type`, whose data and sentence are those of `refusal`. */
const asApiError = <Self, Code extends ApiErrorCode, Fields extends Schema.Struct.Fields>(
  type: ApiErrorClass<Self, Code, Fields>,
  refusal: OperationCallRefused,
) =>
  Schema.decodeUnknownEffect(type.data)(refusal.data).pipe(
    // The core built the refusal from the catalog entry of `type`'s code.
    Effect.orDie,
    Effect.flatMap((data) => Effect.fail(apiError(type, data))),
  );

/**
 * Fails with the API error of `refusal`: the route's own code, or `OperationRefused` with the
 * operation's code, data, and sentence.
 */
const refusalError = (refusal: OperationCallRefused) => {
  switch (refusal.code) {
    case OperationUnknown.code:
      return asApiError(OperationUnknown, refusal);
    case OperationParametersInvalid.code:
      return asApiError(OperationParametersInvalid, refusal);
    case OperationInProgress.code:
      return asApiError(OperationInProgress, refusal);
    case PluginNotRunning.code:
      return asApiError(PluginNotRunning, refusal);
    case PluginOperationFailed.code:
      return asApiError(PluginOperationFailed, refusal);
    default:
      return Effect.fail(
        OperationRefused.make({
          code: refusal.code,
          data: refusal.data,
          message: refusal.message,
        }),
      );
  }
};

/**
 * Serves `POST /api/operations/:operation`: finds the operation, checks the request's token
 * ceiling, and calls it through `PluginOperations`, which decodes the parameters, checks the
 * caller's right, and runs one call of the same operation, parameters, and repository at a time.
 */
const callOperation = Effect.fn("Http.callOperation")(function* (
  name: OperationName,
  payload: OperationCallPayload,
) {
  yield* Effect.annotateCurrentSpan({ operation: name });
  const found = yield* Effect.serviceOption(PluginOperations);
  if (Option.isNone(found)) {
    yield* Effect.logInfo("Operation refused; operations run once setup is complete", {
      operation: name,
    });
    return yield* apiError(Unavailable, { feature: "operator_actions" });
  }
  const operations = found.value;
  const descriptor = (yield* operations.descriptors).find((declared) => declared.name === name);
  if (descriptor === undefined) {
    yield* Effect.logInfo("Operation refused; nothing declares it", { operation: name });
    return yield* apiError(OperationUnknown, { operation: name });
  }
  yield* admitCeiling(descriptor);
  const caller = yield* requestCaller(name);
  const answer = yield* operations
    .call(name, payload.parameters, Option.fromNullOr(payload.repository), caller)
    .pipe(
      Effect.catchTags({
        AccessDenied: ({ permission }) => Effect.fail(denied("permission", permission, name)),
        OperationCallRefused: refusalError,
      }),
    );
  return Message.make({ code: answer.code, data: answer.data, message: answer.message });
});

const decodeJsonObject = Schema.decodeUnknownOption(Schema.JsonObject);

/**
 * Returns the JSON Schema of `descriptor`'s parameters, with its definitions under `$defs`, or a
 * schema that accepts any object when it isn't JSON.
 */
const parametersJsonSchema = (descriptor: OperationDescriptor): Schema.JsonObject => {
  const { schema, definitions } = Schema.toJsonSchemaDocument(descriptor.parameters);
  return Option.getOrElse(
    decodeJsonObject(
      Object.keys(definitions).length === 0 ? schema : { ...schema, $defs: definitions },
    ),
    () => ({ type: "object" }),
  );
};

/** Returns the operations that the loaded plugins of `operations` declare, as a client lists them. */
export const pluginOperationViews = (
  operations: Option.Option<PluginOperations["Service"]>,
): ReadonlyArray<PluginOperationView> =>
  [...loadedOperations(operations).values()].map(({ plugin, descriptor, label }) => ({
    name: descriptor.name,
    plugin,
    label,
    permission: descriptor.permission,
    scope: descriptor.scope === "repository" ? "repository" : "instance",
    confirm: descriptor.confirm,
    parameters: parametersJsonSchema(descriptor),
  }));

/** Serves `GET /api/operations`: the operations of the loaded plugins, none in setup mode. */
const pluginOperations = Effect.gen(function* () {
  const found = yield* Effect.serviceOption(PluginOperations);
  const operations = pluginOperationViews(found);
  yield* Effect.logDebug("Listed the plugins' operations", { operations: operations.length });
  return operations;
}).pipe(Effect.withSpan("Http.pluginOperations"));

/** The handlers of the operator API's `operations` group. */
export const operationsHandlers = HttpApiBuilder.group(OperatorApi, "operations", (routes) =>
  routes
    .handle("callOperation", ({ params, payload }) => callOperation(params.operation, payload))
    .handle("pluginOperations", () => pluginOperations),
);
