import { jsonKey } from "@usine/core/json-key";
import { CallTarget, OperationCall, OperationName } from "@usine/core/permission-request";
import { OperationName as PluginOperationName } from "@usine/core/plugin";
import { RepositoryName } from "@usine/core/repository";
import type { CallResolution } from "@usine/orchestrator/operator";
import type { ResolvedOperationCall } from "@usine/orchestrator/plugins/operations";
import {
  type CallRequest,
  callParameters,
  decodeCallRequest,
  isCallOperation,
  needsMoreThanRead,
} from "@usine/orchestrator/operator/http";
import { Effect, Option, Result, Schema } from "effect";
import {
  CALL_OPERATION_TOOL,
  type CallOperationTool,
  type OperatorTool,
  operatorRequest,
  type ToolArguments,
} from "../mcp/tools.ts";

const Scalar = Schema.Union([Schema.String, Schema.Finite]);

/** The text of each path parameter of a call; `operatorRequest` has checked that each is a scalar. */
const pathParameters = (tool: OperatorTool, args: ToolArguments) =>
  Object.fromEntries(
    tool.pathParameters.flatMap((name) =>
      Option.toArray(
        Option.map(Schema.decodeUnknownOption(Scalar)(args[name]), (value) => [
          name,
          String(value),
        ]),
      ),
    ),
  );

/**
 * Returns the operation call that a turn makes with `tool` and `args`: its target in words, the
 * scope that its permission is checked on, and the permission that it needs, as `resolve` finds
 * them. The Operator resolves a write operation, and the configuration editor a configuration
 * write. The call is stored with its input as resolved, such as a short loop name qualified with
 * its project. Fails with the text that the model reads when the arguments are invalid, or when
 * `resolve` fails because the target isn't found or a turn can't request the call.
 */
export const operationCall = Effect.fn("Supervisor.operationCall")(function* (
  tool: OperatorTool,
  args: ToolArguments,
  resolve: (request: CallRequest) => Effect.Effect<CallResolution<CallRequest>, string>,
) {
  yield* Effect.annotateCurrentSpan({ tool: tool.name });
  const request = operatorRequest(tool, args);
  if (Result.isFailure(request)) return yield* Effect.fail(request.failure);
  const operation = tool.name;
  if (!needsMoreThanRead(tool.permission) || !isCallOperation(operation))
    return yield* Effect.die(new Error(`The ${operation} tool needs no more than read`));
  const call = yield* decodeCallRequest(operation, {
    params: pathParameters(tool, args),
    body: args.body,
  }).pipe(
    Effect.mapError((error) => `The arguments are invalid: ${error.message}`),
    Effect.tapError((reason) =>
      Effect.logInfo("Supervisor call refused", { tool: operation, reason }),
    ),
  );
  const resolved = yield* resolve(call);
  return OperationCall.make({
    operation: OperationName.make(operation),
    summary: tool.descriptor.title ?? operation,
    arguments: { ...args, ...callParameters(resolved.request) },
    target: resolved.target,
    effects: resolved.effects,
    scope: resolved.scope,
    permission: resolved.permission,
  });
});

/** The arguments of a turn's call of `callOperation`. */
const PluginCallArguments = Schema.Struct({
  operation: PluginOperationName,
  parameters: Schema.optionalKey(Schema.JsonObject),
  repository: RepositoryName.pipe(Schema.NullOr, Schema.optionalKey),
});

/** The most characters of a call's target, as `CallTarget` takes it. */
const TARGET_LENGTH = 300;

/** Returns the target of a plugin operation's call in words: its label, repository, parameters. */
const pluginCallTarget = (
  label: string,
  parameters: Schema.JsonObject,
  repository: Option.Option<RepositoryName>,
) => {
  const text = [
    label,
    ...Option.toArray(Option.map(repository, (name) => `on ${name}`)),
    ...(Object.keys(parameters).length === 0 ? [] : [`with ${jsonKey(parameters)}`]),
  ].join(" ");
  return CallTarget.make(
    text.length <= TARGET_LENGTH ? text : `${text.slice(0, TARGET_LENGTH - 1)}…`,
  );
};

/**
 * Returns the operation call that a turn makes with the tool `callOperation` and `args`: the
 * operation's label as its summary, its label, repository, and parameters as its target, and the
 * permission and scope that `resolve` finds from the operation's descriptor. Fails with the text
 * that the model reads when the arguments are invalid, when the tool doesn't offer the operation,
 * or when `resolve` fails.
 */
export const pluginOperationCall = Effect.fn("Supervisor.pluginOperationCall")(function* (
  tool: CallOperationTool,
  args: ToolArguments,
  resolve: (
    operation: PluginOperationName,
    parameters: Schema.JsonObject,
    repository: Option.Option<RepositoryName>,
  ) => Effect.Effect<ResolvedOperationCall, string>,
) {
  yield* Effect.annotateCurrentSpan({ tool: tool.name });
  const decoded = yield* Schema.decodeUnknownEffect(PluginCallArguments)(args).pipe(
    Effect.mapError((error) => `The arguments are invalid: ${error.message}`),
    Effect.tapError((reason) =>
      Effect.logInfo("Supervisor call refused", { tool: CALL_OPERATION_TOOL, reason }),
    ),
  );
  const { operation } = decoded;
  if (!tool.listed.includes(operation)) {
    yield* Effect.logInfo("Supervisor call refused: no loaded plugin offers the operation", {
      operation,
    });
    return yield* Effect.fail(
      `No loaded plugin offers the operation ${operation}. Call one of the operations that the tool's description lists.`,
    );
  }
  const parameters = decoded.parameters ?? {};
  const resolved = yield* resolve(operation, parameters, Option.fromNullishOr(decoded.repository));
  const { descriptor, label } = resolved.operation;
  if (!needsMoreThanRead(descriptor.permission))
    return yield* Effect.die(new Error(`The operation ${operation} needs no more than read`));
  return OperationCall.make({
    operation: OperationName.make(CALL_OPERATION_TOOL),
    summary: label,
    arguments: {
      operation,
      parameters,
      repository: Option.getOrNull(resolved.repository),
    },
    effects: [{ kind: "source", id: resolved.operation.plugin }],
    target: pluginCallTarget(label, parameters, resolved.repository),
    scope: resolved.scope,
    permission: descriptor.permission,
  });
});
