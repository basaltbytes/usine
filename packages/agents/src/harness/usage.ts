import {
  type AgentSessionId,
  ContextUsage,
  type SessionTokensUpdated,
  TokenBreakdown,
  TokenCount,
  UsdAmount,
} from "@usine/core/agent/session";
import { Effect, flow, Option, Schema } from "effect";
import type { CodexTokenUsage } from "../protocol/codex/codex.ts";
import { UsageCount } from "../protocol/count.ts";
import type { Usage } from "@earendil-works/pi-ai";
import type { PiSession } from "./pi/sdk.ts";
import { isModelAnswer } from "./claude/codec.ts";
import { LONG_CONTEXT_INPUT_TOKENS } from "./codex/descriptor.ts";

const Dollars = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));
const requestContext = (used: number, window: number | null | undefined) =>
  window === undefined || window === null
    ? Option.none<ContextUsage>()
    : ContextUsage.makeOption({ used, window });

const PiUsage = Schema.Struct({
  role: Schema.Literal("assistant"),
  usage: Schema.Struct({
    input: UsageCount,
    output: UsageCount,
    cacheWrite: UsageCount,
    cost: Schema.optionalKey(Schema.Struct({ total: Dollars })),
  }),
});

/** A session's token count and, if the harness reports one, its cost in dollars. */
export interface SessionUsage {
  readonly totalTokens: TokenCount;
  readonly costUsd: Option.Option<UsdAmount>;
}

/**
 * Returns the usage of one completed Pi assistant message: output plus uncached input, where cache
 * writes count and cache reads do not, and the dollar cost if Pi reports one.
 */
export const piMessageUsage = flow(
  Schema.decodeUnknownOption(PiUsage),
  Option.map(({ usage }): SessionUsage => ({
    totalTokens: TokenCount.make(usage.output + usage.input + usage.cacheWrite),
    costUsd: Option.map(Option.fromNullishOr(usage.cost), ({ total }) => UsdAmount.make(total)),
  })),
);

/** Pi persists the message after notifying subscribers, so its estimate still covers the
 * previous request. Pair the new message's input counts with Pi's model window.
 */
export const piContext = ({ input, cacheRead, cacheWrite }: Usage, session: PiSession) =>
  requestContext(input + cacheRead + cacheWrite, session.getContextUsage?.()?.contextWindow);

/** Adds a message's usage to a session total; the cost is `Some` once any message has a cost. */
export const addUsage = (total: SessionUsage, message: SessionUsage): SessionUsage => ({
  totalTokens: TokenCount.make(total.totalTokens + message.totalTokens),
  costUsd: Option.isNone(message.costUsd)
    ? total.costUsd
    : Option.some(UsdAmount.make(Option.getOrElse(total.costUsd, () => 0) + message.costUsd.value)),
});

const ClaudeAssistantUsage = Schema.Struct({
  type: Schema.Literal("assistant"),
  parent_tool_use_id: Schema.String.pipe(Schema.NullOr, Schema.optionalKey),
  message: Schema.Struct({
    id: Schema.NonEmptyString,
    model: Schema.optionalKey(Schema.String),
    usage: Schema.Struct({
      input_tokens: UsageCount,
      output_tokens: UsageCount,
      cache_read_input_tokens: UsageCount.pipe(Schema.NullOr, Schema.optionalKey),
      cache_creation_input_tokens: UsageCount.pipe(Schema.NullOr, Schema.optionalKey),
    }),
  }),
});
const ClaudeModelUsage = Schema.Struct({
  inputTokens: UsageCount,
  outputTokens: UsageCount,
  cacheCreationInputTokens: UsageCount,
  costUSD: Schema.optionalKey(Dollars),
  contextWindow: Schema.Finite.pipe(Schema.NullOr, Schema.optionalKey),
});
const ClaudeModelUsages = Schema.Record(Schema.String, ClaudeModelUsage);
const ClaudeResultUsage = Schema.Struct({
  type: Schema.Literal("result"),
  modelUsage: ClaudeModelUsages,
  /** This process's usage since its previous result; absent from older Claude Code versions. */
  model_usage_since_last_result: Schema.optionalKey(ClaudeModelUsages),
});
const decodeAssistant = Schema.decodeUnknownOption(ClaudeAssistantUsage);
const decodeResult = Schema.decodeUnknownOption(ClaudeResultUsage);

/** Claude can omit the assistant model's date suffix in the result's usage keys. */
const claudeContext = (
  request: (typeof ClaudeAssistantUsage.Type)["message"],
  models: typeof ClaudeModelUsages.Type,
) => {
  const { model, usage } = request;
  if (model === undefined) return Option.none<ContextUsage>();
  const window = (models[model] ?? models[model.replace(/-\d{8}$/u, "")])?.contextWindow;
  return requestContext(
    usage.input_tokens +
      (usage.cache_read_input_tokens ?? 0) +
      (usage.cache_creation_input_tokens ?? 0),
    window,
  );
};

/** The usage that a Claude result's `modelUsage` counts, as `claudeTokenMeter` counts it. */
const modelsUsage = (models: typeof ClaudeModelUsages.Type): SessionUsage => {
  const counted = Object.values(models);
  const priced = counted.flatMap(({ costUSD }) => (costUSD === undefined ? [] : [costUSD]));
  return {
    totalTokens: TokenCount.make(
      counted.reduce(
        (sum, model) =>
          sum + model.outputTokens + model.inputTokens + model.cacheCreationInputTokens,
        0,
      ),
    ),
    costUsd:
      priced.length === 0
        ? Option.none()
        : Option.some(UsdAmount.make(priced.reduce((sum, value) => sum + value, 0))),
  };
};

/** A Claude process's cumulative usage, as `SessionTokensUpdated` saves it. */
export type ProcessUsage = Option.Option.Value<SessionTokensUpdated["processUsage"]>;

/**
 * Returns a Claude token meter: live message usage between results, reconciled with the cumulative
 * `modelUsage` at each result. Consumption is output plus input plus cache creation, because the
 * SDK's input counts exclude cache reads and writes; repeated blocks with one message ID count only
 * their added tokens, including blocks replayed after the `seed` was saved. The cost is the SDK's
 * `costUSD` estimate and changes only at a result. `covered` reports that the output checkpoint
 * covers every message read so far. Superseded message IDs are then omitted from saved usage;
 * the latest ID per parent tool remains until a later message in that stream or the turn result.
 */
export const claudeTokenMeter = (seed: ProcessUsage = NO_USAGE) => {
  let total: number = seed.totalTokens;
  let cost = seed.costUsd;
  let request = Option.none<(typeof ClaudeAssistantUsage.Type)["message"]>();
  const messages = new Map<string, TokenCount>(Object.entries(seed.messages ?? {}));
  // The IDs whose counts are saved, because their messages can recur or remain uncheckpointed.
  const replayable = new Set(messages.keys());
  const active = new Map<string | null, string>();
  const superseded = new Set<string>();
  const usage = (): ProcessUsage => {
    const counted = { totalTokens: TokenCount.make(total), costUsd: cost };
    if (replayable.size === 0) return counted;
    return {
      ...counted,
      messages: Object.fromEntries(
        [...replayable].flatMap((id) => {
          const count = messages.get(id);
          return count === undefined ? [] : [[id, count] as const];
        }),
      ),
    };
  };
  return {
    read: (message: Schema.Json) => {
      const assistant = decodeAssistant(message);
      if (Option.isSome(assistant)) {
        const { id, usage: tokens } = assistant.value.message;
        const parent = assistant.value.parent_tool_use_id ?? null;
        if (parent === null && isModelAnswer(message))
          request = Option.some(assistant.value.message);
        const previousId = active.get(parent);
        if (previousId !== undefined && previousId !== id) superseded.add(previousId);
        active.set(parent, id);
        const consumed =
          tokens.output_tokens + tokens.input_tokens + (tokens.cache_creation_input_tokens ?? 0);
        const previous = messages.get(id) ?? 0;
        total += Math.max(0, consumed - previous);
        messages.set(id, TokenCount.make(Math.max(previous, consumed)));
        replayable.add(id);
        return Option.some({ ...usage(), context: Option.none<ContextUsage>() });
      }
      const result = decodeResult(message);
      if (Option.isNone(result)) return Option.none();
      for (const id of replayable) superseded.add(id);
      active.clear();
      const counted = modelsUsage(result.value.modelUsage);
      total = Math.max(total, counted.totalTokens);
      if (Option.isSome(counted.costUsd)) cost = counted.costUsd;
      const context = Option.flatMap(request, (latest) =>
        claudeContext(latest, result.value.modelUsage),
      );
      request = Option.none();
      return Option.some({ ...usage(), context });
    },
    covered: () => {
      for (const id of superseded) replayable.delete(id);
      superseded.clear();
    },
  };
};

const NO_USAGE: SessionUsage = { totalTokens: TokenCount.make(0), costUsd: Option.none() };

/**
 * How the first result of a Claude process settled the usage that Claude restored from the resumed
 * session. `resultTokens` is what the result's `modelUsage` counts. `processTokens` is what it
 * counts for this process alone, or `None` when Claude Code doesn't report it; the meter then
 * treats nothing as restored. `restored` is the difference, which the meter counts once.
 */
export interface RestoredUsage {
  readonly resultTokens: TokenCount;
  readonly processTokens: Option.Option<TokenCount>;
  readonly restored: SessionUsage;
}

/** Logs how the first result of session `sessionId`'s new process settled the usage that Claude restored. */
export const logRestoredUsage = (
  sessionId: AgentSessionId,
  { resultTokens, processTokens, restored }: RestoredUsage,
) =>
  Option.match(processTokens, {
    onNone: () =>
      Effect.logInfo("Claude result reports no usage of this process alone; counting all of it", {
        sessionId,
        resultTokens,
      }),
    onSome: (processTokens) =>
      restored.totalTokens > 0
        ? Effect.logInfo("Claude restored the resumed session's usage; counting it once", {
            sessionId,
            resultTokens,
            processTokens,
            restoredTokens: restored.totalTokens,
          })
        : Effect.logInfo("Claude restored no usage of the resumed session", {
            sessionId,
            resultTokens,
            processTokens,
          }),
  });

/** A session meter's reading: the session's usage and, at a process's first result, `restored`. */
export interface SessionReading {
  readonly usage: SessionUsage & {
    readonly processUsage: Option.Option<ProcessUsage>;
    readonly context: Option.Option<ContextUsage>;
  };
  readonly restored: Option.Option<RestoredUsage>;
}

const subtractUsage = (total: SessionUsage, part: SessionUsage): SessionUsage => ({
  totalTokens: TokenCount.make(Math.max(0, total.totalTokens - part.totalTokens)),
  costUsd: Option.map(total.costUsd, (cost) =>
    UsdAmount.make(Math.max(0, cost - Option.getOrElse(part.costUsd, () => 0))),
  ),
});

/**
 * Returns a Claude token meter for a session that another process can resume. `read` returns the
 * session's usage: the current process's, as `claudeTokenMeter` reads it, plus the earlier
 * processes'. `restart` starts on a new process and returns the usage checkpoint to persist.
 * `covered` works as in `claudeTokenMeter`.
 *
 * Claude Code can restore a resumed session's totals, so the `modelUsage` of a new process's
 * results can count earlier processes' usage too. At the first result of a process that `seed`
 * doesn't retain, that follows `restart`, or that `seed` retains before its first result, the
 * restored usage is `modelUsage` minus `model_usage_since_last_result`; the meter counts it once
 * and `read` reports it. Until then, the process usage that `read` and `restart` return sets
 * `awaitsFirstResult`, so that a meter reattached to the process from that checkpoint settles it.
 */
export const claudeSessionMeter = (
  seed: SessionUsage & { readonly processUsage?: Option.Option<ProcessUsage> } = NO_USAGE,
  retained = false,
) => {
  const retainedUsage = retained ? (seed.processUsage ?? Option.none()) : Option.none();
  let current: ProcessUsage = retained ? Option.getOrElse(retainedUsage, () => seed) : NO_USAGE;
  let earlier = subtractUsage(seed, current);
  let meter = claudeTokenMeter(current);
  // Whether the current process hasn't reported a result yet.
  let unsettled =
    !retained ||
    Option.exists(retainedUsage, ({ awaitsFirstResult }) => awaitsFirstResult === true);
  const checkpoint = (usage: ProcessUsage): ProcessUsage =>
    unsettled ? { ...usage, awaitsFirstResult: true } : usage;
  const settle = (message: Schema.Json): Option.Option<RestoredUsage> => {
    if (!unsettled) return Option.none();
    const result = decodeResult(message);
    if (Option.isNone(result)) return Option.none();
    unsettled = false;
    const counted = modelsUsage(result.value.modelUsage);
    const own = Option.map(
      Option.fromNullishOr(result.value.model_usage_since_last_result),
      modelsUsage,
    );
    const restored = Option.match(own, {
      onNone: () => NO_USAGE,
      onSome: (process) => subtractUsage(counted, process),
    });
    earlier = subtractUsage(earlier, restored);
    return Option.some({
      resultTokens: counted.totalTokens,
      processTokens: Option.map(own, ({ totalTokens }) => totalTokens),
      restored,
    });
  };
  return {
    read: (message: Schema.Json): Option.Option<SessionReading> => {
      const restored = settle(message);
      return Option.map(meter.read(message), ({ context, ...usage }) => {
        current = usage;
        return {
          usage: {
            ...addUsage(earlier, usage),
            context,
            processUsage: Option.some(checkpoint(usage)),
          },
          restored,
        };
      });
    },
    restart: () => {
      unsettled = true;
      earlier = addUsage(earlier, current);
      current = NO_USAGE;
      meter = claudeTokenMeter();
      return { ...earlier, processUsage: Option.some(checkpoint(current)) };
    },
    covered: () => meter.covered(),
  };
};

type CodexTokenCounts = CodexTokenUsage["tokenUsage"]["total"];

/**
 * Returns a Codex thread's consumption: output plus uncached input. The thread's `totalTokens` counts
 * the whole context on every turn, so it is not used.
 */
export const codexThreadTokens = (total: CodexTokenCounts): TokenCount =>
  TokenCount.make(total.outputTokens + Math.max(0, total.inputTokens - total.cachedInputTokens));

/** Returns Codex token counts per billing rate. */
export const codexTokenBreakdown = (counts: CodexTokenCounts) =>
  TokenBreakdown.make({
    input: Math.max(
      0,
      counts.inputTokens - counts.cachedInputTokens - (counts.cacheWriteInputTokens ?? 0),
    ),
    cachedInput: counts.cachedInputTokens,
    cacheWrite: counts.cacheWriteInputTokens ?? 0,
    output: counts.outputTokens,
  });

const sameBreakdown = (left: TokenBreakdown, right: TokenBreakdown) =>
  left.input === right.input &&
  left.cachedInput === right.cachedInput &&
  left.cacheWrite === right.cacheWrite &&
  left.output === right.output;

const addBreakdown = (left: TokenBreakdown, right: TokenBreakdown) =>
  TokenBreakdown.make({
    input: left.input + right.input,
    cachedInput: left.cachedInput + right.cachedInput,
    cacheWrite: left.cacheWrite + right.cacheWrite,
    output: left.output + right.output,
  });

/** A Codex thread's usage, as `SessionTokensUpdated` reports it. */
interface CodexUsage {
  readonly context: Option.Option<ContextUsage>;
  readonly totalTokens: TokenCount;
  readonly breakdown: Option.Option<TokenBreakdown>;
  readonly longContext: Option.Option<TokenBreakdown>;
}

/**
 * What a Codex token meter did with a notification's latest request above
 * `LONG_CONTEXT_INPUT_TOKENS`: added it to the long-context tokens, or skipped it because the
 * notification repeated the previous one.
 */
export type CodexLongRequest = "tallied" | "repeated";

/** A Codex token meter's reading of one token usage notification. */
export interface CodexTokenReading {
  readonly usage: CodexUsage;
  /** `None` when the latest request has at most `LONG_CONTEXT_INPUT_TOKENS` input tokens. */
  readonly longRequest: Option.Option<CodexLongRequest>;
}

/**
 * Returns a Codex token meter that `read` advances with each token usage notification of a thread.
 * Codex reports the thread's cumulative usage and its latest model request's usage. The meter adds
 * that request to the long-context tokens when its input exceeds `LONG_CONTEXT_INPUT_TOKENS`. A
 * notification whose cumulative usage matches the previous one, such as one that Codex repeats
 * with a rate-limit update or on a resumed thread, adds nothing. `seed` is the session's last
 * saved report, from which a resumed thread continues.
 */
export const codexTokenMeter = (
  seed: {
    readonly breakdown?: Option.Option<TokenBreakdown>;
    readonly longContext?: Option.Option<TokenBreakdown>;
  } = {},
) => {
  let previous = seed.breakdown ?? Option.none();
  let longContext = seed.longContext ?? Option.none();
  return {
    read: ({
      total,
      last,
      modelContextWindow,
    }: CodexTokenUsage["tokenUsage"]): CodexTokenReading => {
      const breakdown = codexTokenBreakdown(total);
      const repeated = Option.exists(previous, (seen) => sameBreakdown(seen, breakdown));
      previous = Option.some(breakdown);
      const long = last.inputTokens > LONG_CONTEXT_INPUT_TOKENS;
      if (long && !repeated) {
        const request = codexTokenBreakdown(last);
        longContext = Option.some(
          Option.match(longContext, {
            onNone: () => request,
            onSome: (tally) => addBreakdown(tally, request),
          }),
        );
      }
      return {
        usage: {
          totalTokens: codexThreadTokens(total),
          context: requestContext(last.inputTokens, modelContextWindow),
          breakdown: Option.some(breakdown),
          longContext,
        },
        longRequest: long
          ? Option.some<CodexLongRequest>(repeated ? "repeated" : "tallied")
          : Option.none(),
      };
    },
  };
};

/** Logs how a Codex token meter's `reading` priced the latest request of `tokenUsage`. */
export const logCodexLongRequest = Effect.fn("CodexTokenMeter.logLongRequest")(function* (
  reading: CodexTokenReading,
  tokenUsage: CodexTokenUsage["tokenUsage"],
  context: { readonly sessionId: string; readonly threadId: string },
) {
  yield* Effect.annotateCurrentSpan(context);
  if (Option.isNone(reading.longRequest)) return;
  const details = {
    ...context,
    inputTokens: tokenUsage.last.inputTokens,
    threshold: LONG_CONTEXT_INPUT_TOKENS,
  };
  if (reading.longRequest.value === "tallied")
    return yield* Effect.logInfo("Codex request priced at long-context rates", details);
  yield* Effect.logInfo(
    "Skipping a repeated Codex token usage report of a long-context request",
    details,
  );
});
