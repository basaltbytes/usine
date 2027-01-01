import type { BrainView } from "@usine/api/brain";
import { Effort, EFFORT_OPTION } from "@usine/core/agent/brain";
import type { BrainDraft } from "@usine/core/agent/model-catalog";
import { Option, Schema } from "effect";

const decodeEffort = Schema.decodeUnknownOption(Effort);

/** Returns the effort that `brain` sets, or `undefined` if the harness chooses it. */
export const effortOf = ({ options }: Pick<BrainView, "options">): Effort | undefined =>
  Option.getOrUndefined(decodeEffort(options.find(({ id }) => id === EFFORT_OPTION)?.value));

/** Returns what a form starts from to change `brain`. */
export const brainDraft = (brain: BrainView): BrainDraft => ({
  harness: brain.harness,
  model: brain.model,
  effort: effortOf(brain),
});

/** Returns `value`, an agent or the supervisor as form JSON, with the brain `brain`. */
export const withBrain = (
  { effort: _effort, ...value }: Schema.JsonObject,
  { harness, model, effort }: BrainDraft,
): Schema.JsonObject => ({
  ...value,
  harness,
  model,
  ...(effort !== undefined && { effort }),
});
