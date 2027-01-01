import { type BrainSpec, type Effort, Harness, ModelId } from "@usine/core/agent/brain";
import type { BillingPool } from "@usine/core/agent/pool";
import { Effect, Option, Schema } from "effect";
import { UnknownModelError } from "../../runtime.ts";
import { isGatewayRoute } from "../capability.ts";
import type { SessionSpec } from "../contract.ts";
import { apiKeys } from "../pool.ts";
import type { NativeTools } from "../role.ts";
import { type AcpConfigOption, type AcpSessionResult, AcpSetConfigResult } from "./codec.ts";
import type { AntigravityConnection } from "./connection.ts";
import { antigravityPlan } from "./descriptor.ts";

/** Effort levels accepted by Antigravity (`agy --effort` and ACP `thought_level`). */
export type AntigravityEffort = "none" | "low" | "medium" | "high" | "xhigh";

/** Maps every usine `Effort` exhaustively to an Antigravity effort / `thought_level` value. */
export const antigravityEffort = (effort: Effort): AntigravityEffort => {
  switch (effort) {
    case "off":
      return "none";
    case "minimal":
    case "low":
      return "low";
    case "medium":
      return "medium";
    case "high":
      return "high";
    case "xhigh":
    case "max":
      return "xhigh";
    default:
      return "medium";
  }
};

/** Returns whether `spec` uses a Gemini API key or gateway slot instead of a host Google login. */
export const isGeminiApiKeyRoute = (spec: SessionSpec): boolean => {
  const route = spec.admitted.context.credential;
  return isGatewayRoute(route) || route === "api-key";
};

/** Resolves the billing pool of an Antigravity session from its admitted credential route. */
export const resolveAntigravityPool = (spec: SessionSpec): BillingPool =>
  isGeminiApiKeyRoute(spec) ? apiKeys.id : antigravityPlan.id;

const EMPTY_STRINGS: ReadonlyArray<string> = [];
const LEVEL_RANK = ["none", "low", "medium", "high", "xhigh"] as const;
const decodeSetConfig = Schema.decodeUnknownOption(AcpSetConfigResult);

/** Finds a config option by `id` or `category`. */
const findOption = (
  options: ReadonlyArray<AcpConfigOption>,
  key: string,
): Option.Option<AcpConfigOption> =>
  Option.fromUndefinedOr(options.find((option) => option.id === key || option.category === key));

/**
 * Extracts the canonical model IDs that `agy acp` advertises in `session`.
 * Prefers the `model` config option's base IDs (e.g. `gemini-4-neon`), falling back to
 * `models.availableModels` if `configOptions` is absent.
 */
export const antigravityModelNames = (session: AcpSessionResult): ReadonlyArray<string> => {
  const fromConfig = Option.flatMap(Option.fromUndefinedOr(session.configOptions), (options) =>
    findOption(options, "model"),
  ).pipe(
    Option.map((option) => (option.options ?? []).map(({ value }) => value)),
    Option.filter((values) => values.length > 0),
  );
  if (Option.isSome(fromConfig)) return fromConfig.value;
  return (session.models?.availableModels ?? []).map(({ modelId }) => modelId);
};

/**
 * Resolves the requested `brain` against the models advertised by `session`.
 * Accepts both base model IDs (e.g. `gemini-4-neon`) and suffixed IDs (e.g. `gemini-4-neon-high`).
 */
export const resolveAntigravityModel = Effect.fn("AntigravityRuntime.resolveModel")(function* (
  session: AcpSessionResult,
  brain: BrainSpec,
) {
  yield* Effect.annotateCurrentSpan({ harness: brain.harness, model: brain.model });
  const configOptions = session.configOptions ?? [];
  const modelOption = findOption(configOptions, "model");
  const baseModels = Option.match(modelOption, {
    onNone: () => EMPTY_STRINGS,
    onSome: (option) => (option.options ?? []).map(({ value }) => value),
  });
  const availableModels = (session.models?.availableModels ?? []).map(({ modelId }) => modelId);

  if (baseModels.includes(brain.model)) {
    return {
      kind: "config" as const,
      modelId: brain.model,
      reportedModel: brain.model,
    };
  }
  if (availableModels.includes(brain.model)) {
    return {
      kind: "direct" as const,
      modelId: brain.model,
      reportedModel: brain.model,
    };
  }
  if (baseModels.length === 0 && availableModels.length === 0) {
    yield* Effect.logWarning(
      "Antigravity advertised no model catalog; skipping launch model check",
      { harness: brain.harness, model: brain.model },
    );
    return {
      kind: Option.isSome(modelOption) ? ("config" as const) : ("direct" as const),
      modelId: brain.model,
      reportedModel: brain.model,
    };
  }

  yield* Effect.logError("Antigravity has no model for the brain", {
    model: brain.model,
    available: baseModels.length > 0 ? baseModels.join(",") : availableModels.join(","),
  });
  return yield* UnknownModelError.make({
    harness: Harness.make("antigravity"),
    model: brain.model,
    message: `Antigravity does not list model "${brain.model}" for this account or API key`,
  });
});

/** Picks the supported `thought_level` closest to `effort` without ever escalating upward. */
const selectThoughtLevel = (
  effort: Effort,
  supported: ReadonlyArray<string>,
): Option.Option<string> => {
  const desired = antigravityEffort(effort);
  if (supported.length === 0) return Option.some(desired);
  if (supported.includes(desired)) return Option.some(desired);
  const desiredRank = LEVEL_RANK.indexOf(desired);
  // Step downward first so `"off"`/`"minimal"`/`"low"` never escalate to `"xhigh"`.
  for (let i = desiredRank - 1; i >= 0; i--) {
    const candidate = LEVEL_RANK[i];
    if (candidate !== undefined && supported.includes(candidate)) return Option.some(candidate);
  }
  // If no lower level exists (e.g. desired `"none"` when lowest supported is `"low"`), pick the
  // lowest supported level.
  for (let i = desiredRank + 1; i < LEVEL_RANK.length; i++) {
    const candidate = LEVEL_RANK[i];
    if (candidate !== undefined && supported.includes(candidate)) return Option.some(candidate);
  }
  return Option.fromUndefinedOr(supported[0]);
};

/**
 * Configures model, thinking effort, and execution mode on an opened ACP session. A brain without an
 * effort keeps the thinking level of the session.
 * Returns the resolved model ID reported on session events.
 */
export const configureAntigravitySession = Effect.fn("AntigravityRuntime.configureSession")(
  function* (
    connection: AntigravityConnection,
    session: AcpSessionResult,
    brain: BrainSpec,
    nativeTools: NativeTools,
  ) {
    const { effort } = brain.options;
    yield* Effect.annotateCurrentSpan({
      harness: brain.harness,
      model: brain.model,
      effort,
      nativeTools,
    });
    const resolved = yield* resolveAntigravityModel(session, brain);
    let configOptions = session.configOptions ?? [];

    if (resolved.kind === "config") {
      const modelOption = findOption(configOptions, "model");
      if (Option.isNone(modelOption) || modelOption.value.currentValue !== resolved.modelId) {
        const updated = yield* connection.request("launch", "session/set_config_option", {
          sessionId: session.sessionId,
          configId: Option.isSome(modelOption) ? modelOption.value.id : "model",
          value: resolved.modelId,
        });
        const decoded = decodeSetConfig(updated);
        if (Option.isSome(decoded) && decoded.value.configOptions !== undefined) {
          configOptions = decoded.value.configOptions;
        }
      }
      const thoughtOption = findOption(configOptions, "thought_level");
      if (effort === undefined && Option.isSome(thoughtOption)) {
        yield* Effect.logInfo("The brain sets no effort; keeping the session's thinking level", {
          harnessSessionId: session.sessionId,
          thoughtLevel: thoughtOption.value.currentValue,
        });
      } else if (effort !== undefined && Option.isSome(thoughtOption)) {
        const supportedLevels = (thoughtOption.value.options ?? []).map(({ value }) => value);
        const level = selectThoughtLevel(effort, supportedLevels);
        if (Option.isSome(level) && thoughtOption.value.currentValue !== level.value) {
          yield* connection.request("launch", "session/set_config_option", {
            sessionId: session.sessionId,
            configId: thoughtOption.value.id,
            value: level.value,
          });
        }
      }
    } else if (session.models?.currentModelId !== resolved.modelId) {
      yield* connection.request("launch", "session/set_model", {
        sessionId: session.sessionId,
        modelId: resolved.modelId,
      });
    }

    const availableModes = (session.modes?.availableModes ?? []).map(({ id }) => id);
    const desiredMode = nativeTools === "all" ? "accept-edits" : "plan";
    if (availableModes.includes(desiredMode)) {
      if (session.modes?.currentModeId !== desiredMode) {
        yield* connection.request("launch", "session/set_mode", {
          sessionId: session.sessionId,
          modeId: desiredMode,
        });
      }
    } else if (availableModes.length > 0) {
      yield* Effect.logWarning(
        "Antigravity ACP session does not advertise the requested execution mode; keeping default",
        {
          desiredMode,
          availableModes: availableModes.join(","),
          currentMode: session.modes?.currentModeId,
        },
      );
    }

    return ModelId.make(resolved.reportedModel);
  },
);
