import type { ModelId } from "@usine/core/agent/brain";
import type { BillingPool } from "@usine/core/agent/pool";
import type { AgentSessionId } from "@usine/core/agent/session";
import { ContextUsage, TokenBreakdown, TokenCount, UsdAmount } from "@usine/core/agent/session";
import { Effect, Option, Schema } from "effect";
import { Base64 } from "effect/encoding";
import {
  AgentCapacityError,
  AgentResultError,
  type AgentSessionError,
  PoolUnavailableError,
  type SessionOperation,
  SessionOperationError,
} from "../../runtime.ts";
import type { PromptAttachment } from "../contract.ts";
import type { UserTurnText } from "../user-turn.ts";
import { type AntigravityClient, AntigravityRequestRefused, operationError } from "./connection.ts";
import { antigravity, LONG_CONTEXT_INPUT_TOKENS } from "./descriptor.ts";

/** An available model entry returned by ACP `session/new`. */
const AcpAvailableModel = Schema.Struct({
  modelId: Schema.NonEmptyString,
  name: Schema.optionalKey(Schema.String),
});

/** One select option of an ACP `configOption`. */
const AcpConfigChoice = Schema.Struct({
  value: Schema.NonEmptyString,
  name: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
});

/** One session configuration option advertised by ACP `session/new` or `session/set_config_option`. */
export const AcpConfigOption = Schema.Struct({
  id: Schema.NonEmptyString,
  category: Schema.optionalKey(Schema.String),
  currentValue: Schema.optionalKey(Schema.String),
  options: AcpConfigChoice.pipe(Schema.Array, Schema.optionalKey),
});
export type AcpConfigOption = typeof AcpConfigOption.Type;

/** Response of ACP `initialize`. */
export const AcpInitializeResult = Schema.Struct({
  protocolVersion: Schema.Finite,
  agentInfo: Schema.optionalKey(
    Schema.Struct({
      name: Schema.optionalKey(Schema.String),
      version: Schema.optionalKey(Schema.String),
    }),
  ),
});
export type AcpInitializeResult = typeof AcpInitializeResult.Type;

/** Response of ACP `session/new` or `session/resume`. */
export const AcpSessionResult = Schema.Struct({
  sessionId: Schema.NonEmptyString,
  models: Schema.optionalKey(
    Schema.Struct({
      availableModels: AcpAvailableModel.pipe(Schema.Array, Schema.optionalKey),
      currentModelId: Schema.optionalKey(Schema.String),
    }),
  ),
  modes: Schema.optionalKey(
    Schema.Struct({
      currentModeId: Schema.optionalKey(Schema.String),
      availableModes: Schema.Struct({
        id: Schema.NonEmptyString,
        name: Schema.optionalKey(Schema.String),
      }).pipe(Schema.Array, Schema.optionalKey),
    }),
  ),
  configOptions: AcpConfigOption.pipe(Schema.Array, Schema.optionalKey),
});
export type AcpSessionResult = typeof AcpSessionResult.Type;

/** Response of ACP `session/set_config_option`, which may return refreshed `configOptions`. */
export const AcpSetConfigResult = Schema.Struct({
  configOptions: AcpConfigOption.pipe(Schema.Array, Schema.optionalKey),
});

/** Token usage metadata returned by ACP `session/prompt` or print mode. */
export const AcpTokenUsage = Schema.Struct({
  inputTokens: Schema.optionalKey(Schema.Finite),
  outputTokens: Schema.optionalKey(Schema.Finite),
  thoughtTokens: Schema.optionalKey(Schema.Finite),
  cachedReadTokens: Schema.optionalKey(Schema.Finite),
  cachedWriteTokens: Schema.optionalKey(Schema.Finite),
  cachedTokens: Schema.optionalKey(Schema.Finite),
  cachedInputTokens: Schema.optionalKey(Schema.Finite),
  totalTokens: Schema.optionalKey(Schema.Finite),
  input_tokens: Schema.optionalKey(Schema.Finite),
  output_tokens: Schema.optionalKey(Schema.Finite),
  thinking_tokens: Schema.optionalKey(Schema.Finite),
  cache_read_tokens: Schema.optionalKey(Schema.Finite),
  cache_write_tokens: Schema.optionalKey(Schema.Finite),
  cached_tokens: Schema.optionalKey(Schema.Finite),
  total_tokens: Schema.optionalKey(Schema.Finite),
});
export type AcpTokenUsage = typeof AcpTokenUsage.Type;

/** Response of ACP `session/prompt`. */
export const AcpPromptResult = Schema.Struct({
  stopReason: Schema.optionalKey(Schema.String),
  usage: Schema.optionalKey(AcpTokenUsage),
  _meta: Schema.optionalKey(
    Schema.Struct({
      antigravity: Schema.optionalKey(
        Schema.Struct({
          turnUsage: Schema.optionalKey(AcpTokenUsage),
        }),
      ),
    }),
  ),
});
export type AcpPromptResult = typeof AcpPromptResult.Type;

/** Content block inside `agent_message_chunk` or `agent_thought_chunk`. */
const AcpTextContent = Schema.Struct({
  type: Schema.optionalKey(Schema.String),
  text: Schema.optionalKey(Schema.String),
});

const AcpToolContentBlock = Schema.Struct({
  type: Schema.optionalKey(Schema.String),
  text: Schema.optionalKey(Schema.String),
  content: Schema.optionalKey(AcpTextContent),
});

/** ACP `session/update` notification payload. */
export const AcpSessionUpdate = Schema.Struct({
  sessionId: Schema.optionalKey(Schema.String),
  update: Schema.Struct({
    sessionUpdate: Schema.NonEmptyString,
    content: Schema.optionalKey(Schema.Union([AcpTextContent, Schema.Array(Schema.Json)])),
    toolCallId: Schema.optionalKey(Schema.String),
    title: Schema.optionalKey(Schema.String),
    kind: Schema.optionalKey(Schema.String),
    status: Schema.optionalKey(Schema.String),
    rawInput: Schema.optionalKey(Schema.Json),
    rawOutput: Schema.optionalKey(Schema.Json),
    used: Schema.optionalKey(Schema.Finite),
    size: Schema.optionalKey(Schema.Finite),
  }),
});
export type AcpSessionUpdate = typeof AcpSessionUpdate.Type;

const decodeToolBlock = Schema.decodeUnknownOption(AcpToolContentBlock);

/** Extracts text from a chunk `content` field (ignoring tool-update content arrays). */
export const extractChunkText = (
  content: AcpSessionUpdate["update"]["content"],
): string | undefined => (Schema.is(AcpTextContent)(content) ? content.text : undefined);

/** Extracts human-readable text from a `tool_call_update` `content` block array. */
export const extractToolContentText = (
  content: AcpSessionUpdate["update"]["content"],
): string | undefined => {
  if (!Array.isArray(content)) return undefined;
  const parts: Array<string> = [];
  for (const item of content) {
    const decoded = decodeToolBlock(item);
    if (Option.isNone(decoded)) continue;
    const text = decoded.value.content?.text ?? decoded.value.text;
    if (text !== undefined && text.length > 0) parts.push(text);
  }
  return parts.length > 0 ? parts.join("\n") : undefined;
};

/** Builds a `ContextUsage` snapshot from ACP `usage_update` `used` and `size` counts. */
export const extractContextUsage = (
  used: number | undefined,
  size: number | undefined,
): Option.Option<ContextUsage> =>
  used === undefined || size === undefined || size <= 0
    ? Option.none()
    : ContextUsage.makeOption({ used: Math.max(0, Math.round(used)), window: Math.round(size) });

/** Decodes an ACP JSON-RPC response payload, failing with `SessionOperationError` on mismatch. */
export const decodeResponse = <A>(
  schema: Schema.Codec<A, unknown, never, unknown>,
  operation: SessionOperation,
  client: Pick<AntigravityClient, "sessionId" | "serverText">,
  label: string,
  payload: Schema.Json,
) =>
  Schema.decodeEffect(schema)(payload).pipe(
    Effect.mapError((cause) =>
      operationError(
        operation,
        client,
        `Antigravity sent an invalid ${label}`,
        client.serverText === "withhold" ? undefined : cause,
      ),
    ),
  );

/** Decodes an ACP notification payload; logs a warning and returns `None` if malformed. */
export const decodeNotification = <A>(
  schema: Schema.Codec<A, unknown, never, unknown>,
  label: string,
  sessionId: AgentSessionId,
  payload: Schema.Json,
) =>
  Schema.decodeEffect(schema)(payload).pipe(
    Effect.asSome,
    Effect.catch((error) =>
      Effect.logWarning(`Ignoring invalid Antigravity ${label}`, {
        sessionId,
        error: String(error),
      }).pipe(Effect.as(Option.none<A>())),
    ),
  );

interface AntigravityUsage {
  readonly totalTokens: TokenCount;
  readonly breakdown: Option.Option<TokenBreakdown>;
  readonly longContext: Option.Option<TokenBreakdown>;
  readonly costUsd: Option.Option<UsdAmount>;
}

/** Sums two `TokenBreakdown` counts. */
export const addBreakdowns = (a: TokenBreakdown, b: TokenBreakdown): TokenBreakdown =>
  TokenBreakdown.make({
    input: TokenCount.make(a.input + b.input),
    cachedInput: TokenCount.make(a.cachedInput + b.cachedInput),
    cacheWrite: TokenCount.make(a.cacheWrite + b.cacheWrite),
    output: TokenCount.make(a.output + b.output),
  });

const EFFORT_SUFFIX = /-(?:none|low|medium|high|xhigh|max)$/u;

/** Looks up the price of `model`, stripping any ACP effort suffix (e.g. `gemini-4-neon-high`). */
export const priceAntigravity = (
  model: ModelId,
  breakdown: TokenBreakdown,
  longContext: Option.Option<TokenBreakdown>,
): Option.Option<UsdAmount> =>
  antigravity.price(model, breakdown, longContext).pipe(
    Option.orElse(() => {
      const base = model.replace(EFFORT_SUFFIX, "");
      return base === model ? Option.none() : antigravity.price(base, breakdown, longContext);
    }),
  );

/** Extracts token breakdown and totals from an ACP or print-mode usage object. */
export const extractUsage = (usage: AcpTokenUsage, model: ModelId): AntigravityUsage => {
  const input = Math.max(0, Math.round(usage.inputTokens ?? usage.input_tokens ?? 0));
  const cachedInput = Math.max(
    0,
    Math.round(
      usage.cachedReadTokens ??
        usage.cachedTokens ??
        usage.cachedInputTokens ??
        usage.cache_read_tokens ??
        usage.cached_tokens ??
        0,
    ),
  );
  const cacheWrite = Math.max(
    0,
    Math.round(usage.cachedWriteTokens ?? usage.cache_write_tokens ?? 0),
  );
  const thought = Math.max(0, Math.round(usage.thoughtTokens ?? usage.thinking_tokens ?? 0));
  const output = Math.max(0, Math.round(usage.outputTokens ?? usage.output_tokens ?? 0)) + thought;
  const billed = input + cacheWrite + output;
  const anyTokens = billed + cachedInput;
  const total =
    billed > 0 ? billed : Math.max(0, Math.round(usage.totalTokens ?? usage.total_tokens ?? 0));
  const breakdown = TokenBreakdown.make({
    input: TokenCount.make(input),
    cachedInput: TokenCount.make(cachedInput),
    cacheWrite: TokenCount.make(cacheWrite),
    output: TokenCount.make(output),
  });
  const longContext =
    input + cachedInput + cacheWrite > LONG_CONTEXT_INPUT_TOKENS
      ? Option.some(breakdown)
      : Option.none<TokenBreakdown>();
  const costUsd =
    anyTokens > 0 ? priceAntigravity(model, breakdown, longContext) : Option.none<UsdAmount>();
  return {
    totalTokens: TokenCount.make(total),
    breakdown: anyTokens > 0 ? Option.some(breakdown) : Option.none(),
    longContext,
    costUsd,
  };
};

/** Builds ACP `session/prompt` content blocks from text and optional file/image attachments. */
export const acpPromptBlocks = (
  text: UserTurnText,
  attachments: ReadonlyArray<PromptAttachment>,
): ReadonlyArray<Schema.Json> => {
  const blocks: Array<Schema.Json> = [{ type: "text", text }];
  for (const attachment of attachments) {
    if (attachment.type === "image") {
      blocks.push({
        type: "image",
        data: Base64.encode(attachment.data),
        mimeType: attachment.mediaType,
      });
    } else {
      blocks.push({
        type: "resource",
        resource: {
          uri: `file://${attachment.path}`,
          mimeType: attachment.mediaType,
          blob: Base64.encode(attachment.data),
        },
      });
    }
  }
  return blocks;
};

const CAPACITY_PATTERN =
  /\b(?:429|RESOURCE_EXHAUSTED|rate[ _-]?limit|quota|out of quota|credit limit|overloaded|capacity)\b/iu;
const AUTH_PATTERN =
  /\b(?:401|403|UNAUTHENTICATED|authentication required|not signed in|invalid api key|api key.*missing|api key.*invalid|sign-in was cancelled)\b/iu;
const SESSION_NOT_FOUND_PATTERN =
  /(?:(?:^|[\s:(])-32002\b|\bunknown session\b|\b(?:session|conversation|trajectory)\b[^.\n]{0,60}\bnot found\b)/iu;

/** Classifies a JSON-RPC error code and message from `agy acp`. */
export const classifyRpcError = (code: number, message: string): AntigravityRequestRefused => {
  if (code === -32000 || AUTH_PATTERN.test(message))
    return AntigravityRequestRefused.make({ code, reason: "authentication" });
  if (code === -32002 || SESSION_NOT_FOUND_PATTERN.test(message))
    return AntigravityRequestRefused.make({ code, reason: "not-found" });
  if (CAPACITY_PATTERN.test(message))
    return AntigravityRequestRefused.make({ code, reason: "capacity" });
  return AntigravityRequestRefused.make({ code, reason: "other" });
};

/** Returns whether a launch error indicates the saved Antigravity conversation no longer exists. */
export const lacksAntigravitySession = (
  error: AgentSessionError | AntigravityRequestRefused,
): boolean => {
  if (Schema.is(AntigravityRequestRefused)(error)) return error.reason === "not-found";
  if (!Schema.is(SessionOperationError)(error) || error.operation !== "launch") return false;
  if (Schema.is(AntigravityRequestRefused)(error.cause)) return error.cause.reason === "not-found";
  return SESSION_NOT_FOUND_PATTERN.test(error.message);
};

/** Converts an ACP turn failure message into a typed capacity, pool, or result error. */
export const failAntigravityTurn = (
  sessionId: AgentSessionId,
  model: ModelId,
  pool: BillingPool,
  message: string,
  cause?: unknown,
): AgentCapacityError | PoolUnavailableError | AgentResultError => {
  const refused = Schema.is(AntigravityRequestRefused)(cause) ? cause : undefined;
  if (refused?.reason === "capacity" || CAPACITY_PATTERN.test(message))
    return AgentCapacityError.make({
      sessionId: Option.some(sessionId),
      message,
    });
  if (refused?.reason === "authentication" || AUTH_PATTERN.test(message))
    return PoolUnavailableError.make({
      harness: antigravity.id,
      model,
      pool,
      message,
    });
  return AgentResultError.make({
    sessionId: Option.some(sessionId),
    message,
  });
};
