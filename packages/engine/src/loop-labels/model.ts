import { AttemptId } from "@usine/core/attempt";
import { ItemKey } from "@usine/core/item";
import { GitHubLabelName } from "@usine/core/label";
import { LoopLabelMoment, LoopName } from "@usine/core/loop";
import { RepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { type Brand, Schema } from "effect";

/**
 * A label change that usine applied, or failed to apply, to a Run's Item for its Loop's `labels`.
 * The lists hold every requested label, including labels that were already in the requested
 * state.
 */
export class LoopLabelRecord extends Schema.Class<
  LoopLabelRecord,
  Brand.Brand<"@usine/engine/loop-labels/model/LoopLabelRecord">
>("@usine/engine/LoopLabelRecord")({
  /** The Run whose Item changed. */
  runId: RunId,
  /** The Attempt whose start, question, or blocker applied the change. */
  attemptId: AttemptId,
  /** The Loop that declares the change. */
  loop: LoopName,
  /** The managed repo of the Item. */
  repository: RepositoryName,
  /** The Run's Item. */
  itemKey: ItemKey,
  /** When usine applied the change. */
  moment: LoopLabelMoment,
  /**
   * The UTC time before the first label request, so GitHub's change times are at or after it,
   * within clock skew.
   */
  at: Schema.DateTimeUtc,
  /** The labels that usine added. */
  added: Schema.Array(GitHubLabelName),
  /** The labels that usine removed. */
  removed: Schema.Array(GitHubLabelName),
  /** Why GitHub refused the change, or `None` once every label request succeeded. */
  failure: Schema.Option(Schema.NonEmptyString),
}) {}

/** GitHub refused a label change that a Loop declares; earlier label requests may have applied. */
export class LoopLabelWriteError extends Schema.TaggedError<
  LoopLabelWriteError,
  Brand.Brand<"@usine/engine/loop-labels/model/LoopLabelWriteError">
>("@usine/engine/LoopLabelWriteError")("LoopLabelWriteError", {
  /** The operator-facing reason, such as GitHub's response. */
  repository: RepositoryName,
  message: Schema.NonEmptyString,
}) {}
