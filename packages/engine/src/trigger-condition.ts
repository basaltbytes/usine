import type { PullRequestSize } from "@usine/core/pull-request";
import { Context, Data, type Effect, type Option, Struct } from "effect";
import type { Submission } from "./engine/submission.ts";

const ADMISSION_SETTING_KEYS = [
  "approval",
  "approvalDecision",
  "itemMode",
  "permissions",
  "ciPolicy",
  "ciInstructions",
  "check",
  "loopWorkers",
  "outcomeInstructions",
  "effectInstructions",
  "cycleLimit",
  "agent",
  "task",
] as const;

/**
 * The Loop settings and task that a queued Event's Run opens with. A recheck can replace them;
 * the Event, Item, revision, cycle generation, and CI evidence stay as recorded.
 */
export type AdmissionSettings = Pick<Submission, (typeof ADMISSION_SETTING_KEYS)[number]>;

/**
 * Returns only the Loop settings and task of `source`, such as those saved with a queued
 * submission. Every other key, such as the Event, Item, or revision, is dropped.
 */
export const savedSettings = (source: AdmissionSettings): AdmissionSettings =>
  Struct.pick(source, ADMISSION_SETTING_KEYS);

/** What a recheck gives the Run that it lets open. */
interface Admission {
  readonly settings: AdmissionSettings;
  /**
   * The pull request's size in the state that the recheck read, or `None` if that state has no
   * usable size; the Run then records none. Absent if the recheck read no state, and the Run
   * records the size in the stored projection.
   */
  readonly size?: Option.Option<PullRequestSize>;
}

/**
 * The result of re-evaluating a queued Event's trigger:
 *
 * - `Matches`: the Item still matches, and the Event's Run opens with `settings`. Admission
 *   persists them with the Event and ignores any other key that `settings` carries.
 * - `NoLongerMatches`: the Item, Loop, or repository changed. A trigger-match mismatch revokes
 *   all queued trigger matches from the queue read before the recheck, because their condition
 *   applies to the Item. A CI fix mismatch revokes only that fix. In both cases, the next
 *   remaining queued Event is rechecked; Events arriving during the recheck stay eligible.
 * - `ItemGone`: the Item no longer exists. The queued Events are revoked, and the Item's
 *   projection is marked gone.
 * - `Undetermined`: the adapter could not read the Item's current state, or could not evaluate the
 *   trigger against it. A trigger match opens with `settings`, which the recheck computes without
 *   reading the Item. A CI fix stays queued, and the next reconcile rechecks it.
 */
export type TriggerRecheck = Data.TaggedEnum<{
  Matches: Admission;
  NoLongerMatches: {};
  ItemGone: {};
  Undetermined: Admission;
}>;

export const TriggerRecheck = Data.taggedEnum<TriggerRecheck>();

/**
 * The service that re-evaluates a Loop's trigger against an Item's current state when the Run
 * ahead of a queued Event closes.
 */
export class TriggerCondition extends Context.Service<
  TriggerCondition,
  {
    /**
     * Fetches current trigger input for the queued submission and returns whether it still
     * matches, the Item is gone, or the trigger could not be re-evaluated.
     */
    readonly recheck: (submission: Submission) => Effect.Effect<TriggerRecheck>;
  }
>()("@usine/engine/trigger-condition/TriggerCondition") {}
