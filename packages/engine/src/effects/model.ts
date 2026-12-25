import { EffectFailureState, EffectMoment } from "@usine/core/effect";
import { AttemptId } from "@usine/core/attempt";
import { ItemKey } from "@usine/core/item";
import { GitHubLabelName } from "@usine/core/label";
import { LoopName } from "@usine/core/loop";
import { RepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { type Brand, Schema } from "effect";

/**
 * A label change that usine sends, or failed to send, to a Run's Item for its Loop's `labels`.
 * The lists hold every requested label, including labels that were already in the requested
 * state.
 */
export class LoopLabelRecord extends Schema.Class<
  LoopLabelRecord,
  Brand.Brand<"@usine/engine/effects/model/LoopLabelRecord">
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
  moment: EffectMoment,
  /**
   * The UTC time before the first label request, so GitHub's change times are at or after it,
   * within clock skew.
   */
  at: Schema.DateTimeUtc,
  /** The labels that usine added. */
  added: Schema.Array(GitHubLabelName),
  /** The labels that usine removed. */
  removed: Schema.Array(GitHubLabelName),
  /**
   * How far the change is. Only `applied`, and `reverted` for one that a later change undid, mean
   * that GitHub accepted every label request.
   */
  state: Schema.Literals([
    "pending",
    "applying",
    "applied",
    "reverted",
    ...EffectFailureState.literals,
  ]),
  /** Why GitHub refused the change, or `None` for a change that it didn't refuse. */
  failure: Schema.Option(Schema.NonEmptyString),
}) {}
