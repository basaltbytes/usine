import type { BrainSpec } from "@usine/core/agent/brain";
import { Effect } from "effect";
import { UnknownModelError } from "../../runtime.ts";
import { claude } from "./descriptor.ts";
import type { ClaudeModelInfo } from "./sdk.ts";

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

/** Checks the requested model against the models that Claude Code offers, before the first prompt. */
export const checkClaudeModel = Effect.fn("ClaudeRuntime.checkModel")(function* (
  models: ReadonlyArray<ClaudeModelInfo>,
  { model }: BrainSpec,
) {
  yield* Effect.annotateCurrentSpan({ model });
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
});
