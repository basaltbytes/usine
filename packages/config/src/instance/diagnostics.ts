import { RepositoryName } from "@usine/core/repository";
import { type Brand, Effect, Match, Schema } from "effect";
import { LaneName } from "../board.ts";
import { GitHubLabelName } from "@usine/core/label";
import { LoopFile } from "../loop.ts";

/** A lane label absent from the instance's declared labels; this warning does not block loading. */
export class UndeclaredLaneLabelWarning extends Schema.TaggedClass<
  UndeclaredLaneLabelWarning,
  Brand.Brand<"@usine/config/instance/diagnostics/UndeclaredLaneLabelWarning">
>("@usine/config/UndeclaredLaneLabelWarning")("UndeclaredLaneLabelWarning", {
  /** The managed repo whose board uses the lane. */
  repository: RepositoryName,
  /** The lane that references the undeclared label. */
  lane: LaneName,
  /** The label absent from the instance declarations. */
  label: GitHubLabelName,
}) {}

/**
 * A label in a loop trigger's `label` or `without` list, or a label literal in its condition, absent
 * from the instance's declared labels; this warning does not block loading.
 */
export class UndeclaredTriggerLabelWarning extends Schema.TaggedClass<
  UndeclaredTriggerLabelWarning,
  Brand.Brand<"@usine/config/instance/diagnostics/UndeclaredTriggerLabelWarning">
>("@usine/config/UndeclaredTriggerLabelWarning")("UndeclaredTriggerLabelWarning", {
  /** The loop whose trigger references the label. */
  loop: LoopFile.fields.name,
  /** The label absent from the instance declarations. */
  label: GitHubLabelName,
}) {}

/**
 * A loop's outcome label absent from the instance's declared labels; this warning does not block
 * loading. An agent can't apply a label that the repository doesn't have, so the loop's runs fail
 * their completion check.
 */
export class UndeclaredOutcomeLabelWarning extends Schema.TaggedClass<
  UndeclaredOutcomeLabelWarning,
  Brand.Brand<"@usine/config/instance/diagnostics/UndeclaredOutcomeLabelWarning">
>("@usine/config/UndeclaredOutcomeLabelWarning")("UndeclaredOutcomeLabelWarning", {
  /** The loop that requires the label. */
  loop: LoopFile.fields.name,
  /** The outcome label absent from the instance declarations. */
  label: GitHubLabelName,
}) {}

/**
 * A label that a loop's `labels` adds or removes and the instance doesn't declare; this warning
 * doesn't block loading. GitHub refuses to add a label that the repository doesn't have, so the
 * change fails.
 */
export class UndeclaredLabelChangeWarning extends Schema.TaggedClass<
  UndeclaredLabelChangeWarning,
  Brand.Brand<"@usine/config/instance/diagnostics/UndeclaredLabelChangeWarning">
>("@usine/config/UndeclaredLabelChangeWarning")("UndeclaredLabelChangeWarning", {
  /** The loop that declares the label change. */
  loop: LoopFile.fields.name,
  /** The changed label absent from the instance declarations. */
  label: GitHubLabelName,
}) {}

/** The diagnostics that don't block a load. */
export const ConfigWarning = Schema.Union([
  UndeclaredLaneLabelWarning,
  UndeclaredTriggerLabelWarning,
  UndeclaredOutcomeLabelWarning,
  UndeclaredLabelChangeWarning,
]);

export type ConfigWarning = typeof ConfigWarning.Type;

/** Logs each warning at Warning level, naming the label and the lane or loop that uses it. */
export const logConfigWarnings = Effect.fn("Config.logWarnings")(function* (
  warnings: ReadonlyArray<ConfigWarning>,
) {
  yield* Effect.forEach(
    warnings,
    (warning) =>
      Match.valueTags(warning, {
        UndeclaredLaneLabelWarning: ({ repository, lane, label }) =>
          Effect.logWarning("Board Lane references an undeclared GitHub label", {
            repository,
            lane,
            label,
          }),
        UndeclaredTriggerLabelWarning: ({ loop, label }) =>
          Effect.logWarning("Loop trigger references an undeclared GitHub label", { loop, label }),
        UndeclaredOutcomeLabelWarning: ({ loop, label }) =>
          Effect.logWarning("Loop outcome label is not a declared GitHub label", { loop, label }),
        UndeclaredLabelChangeWarning: ({ loop, label }) =>
          Effect.logWarning("Loop label change uses a label that isn't declared", { loop, label }),
      }),
    { discard: true },
  );
});
