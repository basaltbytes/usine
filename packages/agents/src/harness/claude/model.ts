import type { BrainSpec } from "@usine/core/agent/brain";
import { Effect } from "effect";
import { UnknownModelError, UnsupportedEffortError } from "../../runtime.ts";
import { claude } from "./descriptor.ts";
import type { ClaudeModelInfo, ClaudeQueryOptions } from "./sdk.ts";

/**
 * Returns every model name that `checkClaudeModel` accepts from `models`: each entry's value, such
 * as the alias `opus`, and the model that it resolves to.
 */
export const claudeModelNames = (
  models: ReadonlyArray<Pick<ClaudeModelInfo, "value" | "resolvedModel">>,
): ReadonlyArray<string> =>
  models.flatMap(({ value, resolvedModel }) =>
    resolvedModel === undefined ? [value] : [value, resolvedModel],
  );

/** Checks the requested model and the effort level sent to Claude Code before the first prompt. */
export const checkClaudeModel = Effect.fn("ClaudeRuntime.checkModel")(function* (
  models: ReadonlyArray<ClaudeModelInfo>,
  { model, effort }: BrainSpec,
  level: ClaudeQueryOptions["effort"],
) {
  yield* Effect.annotateCurrentSpan({ model, effort });
  const entry =
    models.find((candidate) => candidate.value === model) ??
    models.find((candidate) => candidate.resolvedModel === model);
  if (entry === undefined) {
    yield* Effect.logError("Claude child rejected an unknown model", { model });
    return yield* UnknownModelError.make({
      harness: claude.id,
      model,
      message: `Claude has no model "${model}"`,
    });
  }

  const levels = entry.supportedEffortLevels ?? [];
  const unsupported =
    effort === "off"
      ? entry.supportsThinkingOff === false
      : level !== undefined && levels.length > 0 && !levels.includes(level);
  if (unsupported) {
    const supported = entry.supportsThinkingOff === true ? [...levels, "off"] : levels;
    yield* Effect.logError("Claude child rejected an unsupported effort", {
      model,
      effort,
      supported,
    });
    return yield* UnsupportedEffortError.make({
      harness: claude.id,
      model,
      effort,
      supported,
      message:
        `Claude model "${model}" doesn't support effort ${effort}.` +
        (supported.length > 0 ? ` Claude offers ${supported.join(", ")}.` : ""),
    });
  }
});
