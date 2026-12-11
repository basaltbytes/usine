import { OperationNotListed } from "@usine/api/errors";
import { apiError } from "@usine/api/messages";
import { type Brand, Context, Effect, Layer, Option, Result, Schema } from "effect";
import { McpProtocol, McpSchema, McpServer } from "effect/ai";
import {
  type OperatorRequest,
  type OperatorResponse,
  type OperatorTool,
  ToolArguments,
  operatorRequest,
  toolResult,
} from "./tools.ts";

/** The MCP protocol revisions that the usine tool server accepts, newest first. */
export const MCP_PROTOCOLS = [
  McpProtocol.v2025_11_25,
  McpProtocol.v2025_06_18,
  McpProtocol.v2025_03_26,
] as const;

/** The operator API could not answer a tool call's request. */
export class OperatorUnavailableError extends Schema.TaggedError<
  OperatorUnavailableError,
  Brand.Brand<"@usine/server/mcp/server/OperatorUnavailableError">
>()("OperatorUnavailableError", { message: Schema.String }) {}

/** Sends a tool call's request to the operator API with the caller's credential. */
export type OperatorCall = (
  request: OperatorRequest,
) => Effect.Effect<OperatorResponse, OperatorUnavailableError>;

const JsonText = Schema.fromJsonString(Schema.Json);

/**
 * Returns the response of `operation.not_listed` when `tool` is `callOperation` and the token
 * doesn't list the operation of `args`, before any request: for every credential, with or without
 * an operation ceiling.
 */
const unlistedOperation = Effect.fn("Mcp.unlistedOperation")(function* (
  tool: OperatorTool,
  args: ToolArguments,
) {
  if (Option.isNone(tool.listed)) return Option.none<OperatorResponse>();
  const operation = Schema.is(Schema.String)(args.operation) ? args.operation : "";
  if (tool.listed.value.includes(operation)) return Option.none<OperatorResponse>();
  yield* Effect.logInfo("Operation refused: the token doesn't list it", { operation });
  const refusal = apiError(OperationNotListed, { operation });
  const text = yield* Schema.encodeEffect(JsonText)({
    code: refusal.code,
    data: refusal.data,
    message: refusal.message,
  }).pipe(Effect.orDie);
  return Option.some<OperatorResponse>({ status: OperationNotListed.status, text });
});

const callTool = Effect.fn("Mcp.callTool")(function* (
  tool: OperatorTool,
  args: ToolArguments,
  call: OperatorCall,
) {
  yield* Effect.annotateCurrentSpan({ tool: tool.name, operation: tool.operationId });
  const unlisted = yield* unlistedOperation(tool, args);
  if (Option.isSome(unlisted)) return toolResult(tool, unlisted.value);
  const request = operatorRequest(tool, args);
  if (Result.isFailure(request)) {
    yield* Effect.logInfo("MCP tool call refused: invalid arguments", {
      tool: tool.name,
      reason: request.failure,
    });
    return yield* McpSchema.InvalidParams.make({ message: request.failure });
  }
  const response = yield* call(request.success).pipe(
    Effect.catchTag("OperatorUnavailableError", ({ message }) =>
      Effect.logWarning("MCP tool call could not reach the operator API", {
        tool: tool.name,
        message,
      }).pipe(Effect.as({ status: 503, text: message })),
    ),
  );
  yield* Effect.logInfo("MCP tool called", { tool: tool.name, status: response.status });
  return toolResult(tool, response);
});

/** Hides a registration from `tools/list`, and leaves it to calls. */
const unlisted = McpServer.visibility(({ method }) => Effect.succeed(method !== "tools/list"));

/**
 * Registers each tool on the current MCP server, and each of `hidden`, which `tools/list` leaves
 * out but a call reaches. Calls go through `call`.
 */
export const registerOperatorTools = Effect.fn("Mcp.registerOperatorTools")(function* (
  tools: ReadonlyArray<OperatorTool>,
  call: OperatorCall,
  hidden: ReadonlyArray<OperatorTool> = [],
) {
  const server = yield* McpServer.McpServer;
  const unlistedServices = yield* Layer.build(unlisted.layer);
  const registrations = [
    ...tools.map((tool) => ({ tool, services: Context.empty() })),
    ...hidden.map((tool) => ({ tool, services: unlistedServices })),
  ];
  for (const { tool, services } of registrations)
    yield* server.addTool({
      tool: tool.descriptor,
      annotations: Context.empty(),
      services,
      handle: (payload) =>
        Schema.decodeUnknownEffect(ToolArguments)(payload ?? {}).pipe(
          Effect.mapError(() =>
            McpSchema.InvalidParams.make({ message: "Pass the arguments as a JSON object." }),
          ),
          Effect.flatMap((args) => callTool(tool, args, call)),
        ),
    });
  yield* Effect.logDebug("MCP tools registered", { count: tools.length, hidden: hidden.length });
});
