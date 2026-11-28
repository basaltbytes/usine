import { type AccessScope, InstanceScope } from "@usine/core/access";
import { ConfigurationEntityKey } from "@usine/config/configuration";
import {
  CallTarget,
  OperationCall,
  OperationName,
  WritePermission,
} from "@usine/core/permission-request";
import {
  entityRequirement,
  isWriteOperation,
  type WriteRequest,
  type WriteResolution,
} from "@usine/orchestrator/operator";
import {
  decodeWriteRequest,
  type operatorPermissions,
  writeParameters,
} from "@usine/orchestrator/operator/http";
import { Effect, Option, Result, Schema } from "effect";
import { type OperatorTool, operatorRequest, type ToolArguments } from "../mcp/tools.ts";

type OperatorPermissions = typeof operatorPermissions;

/** The operations whose rule the configuration editor states. */
type ConfigurationOperation = {
  [K in keyof OperatorPermissions]: OperatorPermissions[K] extends "maintain" ? K : never;
}[keyof OperatorPermissions];

const Scalar = Schema.Union([Schema.String, Schema.Finite]);

/** The text of the scalar argument `name`, if the call has one. */
const argument = (args: ToolArguments, name: string) =>
  Schema.decodeUnknownOption(Scalar)(args[name]).pipe(Option.map(String));

/** What a configuration call acts on, in words, and the permission and scope that it needs. */
interface Located {
  readonly target: string;
  readonly permission: WritePermission;
  readonly scope: AccessScope;
}

const refusedBindings =
  "Role bindings are member access, which a supervisor turn can't request. A member changes them in Configuration > Role bindings.";
const refusedRevert =
  "A revert can change any configuration entity, role bindings included, which a supervisor turn can't request. A member reverts a revision in Configuration > History.";

/**
 * Returns the configuration entity that a write names and the permission and scope that the
 * configuration editor checks for it, or what is wrong with the arguments.
 */
const entityWrite = (args: ToolArguments): Result.Result<Located, string> => {
  const kind = Option.getOrElse(argument(args, "kind"), () => "");
  const identifier = Option.getOrElse(argument(args, "identifier"), () => "");
  const key = Schema.decodeUnknownOption(ConfigurationEntityKey)({ kind, identifier });
  if (Option.isNone(key))
    return Result.fail("Pass kind as a configuration entity kind, and identifier.");
  if (key.value.kind === "binding") return Result.fail(refusedBindings);
  const requirement = Option.flatMap(entityRequirement(key.value, "maintain"), (needed) =>
    Option.map(
      // A maintainer can change only a project's lanes; the editor requires an admin for the rest.
      Schema.decodeUnknownOption(WritePermission)(
        key.value.kind === "project" ? "admin" : needed.permission,
      ),
      (permission) => ({ permission, scope: needed.scope }),
    ),
  );
  if (Option.isNone(requirement)) return Result.fail("Pass identifier as a project ID.");
  return Result.succeed({ target: `${kind} ${identifier}`, ...requirement.value });
};

/** What each configuration operation's call acts on, or why a turn can't request it. */
type ConfigurationCalls = {
  readonly [K in ConfigurationOperation]: (args: ToolArguments) => Result.Result<Located, string>;
};

const configurationCalls: ConfigurationCalls = {
  checkLoop: () =>
    Result.succeed({ target: "the instance", permission: "maintain", scope: InstanceScope.make() }),
  replaceConfigurationEntity: entityWrite,
  deleteConfigurationEntity: entityWrite,
  revertConfigurationRevision: () => Result.fail(refusedRevert),
};

const isConfigurationOperation = (name: string): name is ConfigurationOperation =>
  Object.hasOwn(configurationCalls, name);

/** The text of each path parameter of a call; `operatorRequest` has checked that each is a scalar. */
const pathParameters = (tool: OperatorTool, args: ToolArguments) =>
  Object.fromEntries(
    tool.pathParameters.flatMap((name) =>
      Option.toArray(Option.map(argument(args, name), (value) => [name, value] as const)),
    ),
  );

/**
 * Returns the operation call that a turn makes with `tool` and `args`: its target in words, the
 * scope that its permission is checked on, and the permission that it needs. The Operator's
 * resolution, which `resolve` asks, decides them for a write operation, and the configuration
 * editor's rule for a configuration operation. A short loop name is stored qualified with its
 * project. Fails with the text that the model reads when the arguments are invalid, the target is
 * refused, or `resolve` fails.
 */
export const operationCall = Effect.fn("Supervisor.operationCall")(function* (
  tool: OperatorTool,
  args: ToolArguments,
  resolve: (request: WriteRequest) => Effect.Effect<WriteResolution, string>,
) {
  yield* Effect.annotateCurrentSpan({ tool: tool.name });
  const request = operatorRequest(tool, args);
  if (Result.isFailure(request)) return yield* Effect.fail(request.failure);
  const operation = OperationName.make(tool.name);
  const summary = tool.descriptor.title ?? tool.name;
  if (isConfigurationOperation(tool.name)) {
    const located = configurationCalls[tool.name](args);
    if (Result.isFailure(located)) {
      yield* Effect.logInfo("Supervisor call refused", {
        tool: tool.name,
        reason: located.failure,
      });
      return yield* Effect.fail(located.failure);
    }
    return OperationCall.make({
      operation,
      summary,
      arguments: args,
      target: CallTarget.make(located.success.target.slice(0, 300)),
      scope: located.success.scope,
      permission: located.success.permission,
    });
  }
  if (!isWriteOperation(tool.name))
    return yield* Effect.die(new Error(`The ${tool.name} tool needs no more than read`));
  const write = yield* decodeWriteRequest(tool.name, {
    params: pathParameters(tool, args),
    body: args.body,
  }).pipe(
    Effect.mapError((error) => `The arguments are invalid: ${error.message}`),
    Effect.tapError((reason) =>
      Effect.logInfo("Supervisor call refused", { tool: tool.name, reason }),
    ),
  );
  const resolved = yield* resolve(write);
  return OperationCall.make({
    operation,
    summary,
    arguments: { ...args, ...writeParameters(resolved.request) },
    target: resolved.target,
    scope: resolved.scope,
    permission: resolved.permission,
  });
});
