import { LoopName } from "@usine/core/loop";
import { RepositoryName } from "@usine/core/repository";
import type { SubmissionResult } from "@usine/core/run/submission";
import { type Brand, type DateTime, type Option, Schema } from "effect";

/** A selected repository whose tick couldn't be handed to the core. */
export class ScheduleTickFailure extends Schema.TaggedClass<
  ScheduleTickFailure,
  Brand.Brand<"@usine/plugin-schedule/cycle/ScheduleTickFailure">
>("@usine/plugin-schedule/ScheduleTickFailure")("ScheduleTickFailure", {
  loop: LoopName,
  repository: RepositoryName,
  /** The UTC cron boundary whose tick failed. */
  scheduledAt: Schema.DateTimeUtc,
  errorTag: Schema.NonEmptyString,
  message: Schema.String,
}) {}

/**
 * A schedule whose cron boundaries couldn't be computed at this instant. `Cron.prev` and
 * `Cron.next` fail when the expression matches no date, such as February 30; the schedule
 * retries next cycle.
 */
export class ScheduleCronFailure extends Schema.TaggedClass<
  ScheduleCronFailure,
  Brand.Brand<"@usine/plugin-schedule/cycle/ScheduleCronFailure">
>("@usine/plugin-schedule/ScheduleCronFailure")("ScheduleCronFailure", {
  loop: LoopName,
  cron: Schema.String,
  tz: Schema.String,
  message: Schema.String,
}) {}

/** A failure of one loop or one selected repository; the other evaluations continue. */
type ScheduleFailure = ScheduleCronFailure | ScheduleTickFailure;

/** The result of evaluating every schedule loop at one instant. */
export interface ScheduleCycle {
  /** The number of subscribed schedule loops evaluated. */
  readonly loops: number;
  /** The number of due loop and repository pairs evaluated. */
  readonly fanout: number;
  /** The core's results for the ticks that matched, including deduplicated submissions. */
  readonly submissions: ReadonlyArray<SubmissionResult>;
  /** The due loop and repository pairs whose condition didn't match. */
  readonly skipped: number;
  /** The loops whose latest cron boundary was already submitted in this process. */
  readonly alreadyFired: number;
  readonly failures: ReadonlyArray<ScheduleFailure>;
  /** The earliest next cron boundary, or `None` without a computable schedule. */
  readonly nextTickAt: Option.Option<DateTime.Utc>;
}
