import { OperationCall, OperationName } from "@usine/core/permission-request";
import type { CallResolution } from "@usine/orchestrator/operator";
import {
  type CallRequest,
  callParameters,
  decodeCallRequest,
  isCallOperation,
  needsMoreThanRead,
} from "@usine/orchestrator/operator/http";
import { Effect, Option, Result, Schema } from "effect";
import { type OperatorTool, operatorRequest, type ToolArguments } from "../mcp/tools.ts";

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
    scope: resolved.scope,
    permission: resolved.permission,
  });
});
