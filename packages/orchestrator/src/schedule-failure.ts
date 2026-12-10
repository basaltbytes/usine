import { AgentName } from "@usine/core/agent";
import { LoopName } from "@usine/core/loop";
import { RepositoryName } from "@usine/core/repository";
import { type Brand, Schema } from "effect";

/** A schedule Loop whose Agent is no longer in the loaded roster. */
export class ScheduleAgentFailure extends Schema.TaggedClass<
  ScheduleAgentFailure,
  Brand.Brand<"@usine/orchestrator/schedule-failure/ScheduleAgentFailure">
>("@usine/orchestrator/ScheduleAgentFailure")("ScheduleAgentFailure", {
  /** The project-qualified loop name. */
  loop: LoopName,
  /** The referenced agent name. */
  agent: AgentName,
  /** The diagnostic text to show to the operator. */
  message: Schema.String,
}) {}

/** A selected repository whose Tick couldn't be evaluated or submitted. */
export class ScheduleTickFailure extends Schema.TaggedClass<
  ScheduleTickFailure,
  Brand.Brand<"@usine/orchestrator/schedule-failure/ScheduleTickFailure">
>("@usine/orchestrator/ScheduleTickFailure")("ScheduleTickFailure", {
  /** The project-qualified loop name. */
  loop: LoopName,
  /** The managed repo, in `owner/name` form. */
  repository: RepositoryName,
  /** The UTC cron boundary whose repository submission failed. */
  scheduledAt: Schema.DateTimeUtc,
  /** The failure tag for callers to classify the error. */
  errorTag: Schema.NonEmptyString,
  /** The diagnostic text to show to the operator. */
  message: Schema.String,
}) {}

/**
 * A schedule whose cron boundaries couldn't be computed at this instant. `Cron.prev` and
 * `Cron.next` fail when the expression matches no date, such as February 30; the schedule
 * retries next cycle.
 */
export class ScheduleCronFailure extends Schema.TaggedClass<
  ScheduleCronFailure,
  Brand.Brand<"@usine/orchestrator/schedule-failure/ScheduleCronFailure">
>("@usine/orchestrator/ScheduleCronFailure")("ScheduleCronFailure", {
  /** The project-qualified loop name. */
  loop: LoopName,
  /** The configured cron expression whose boundaries could not be computed. */
  cron: Schema.String,
  /** The configured schedule time zone. */
  tz: Schema.String,
  /** The diagnostic text to show to the operator. */
  message: Schema.String,
}) {}

/**
 * A schedule evaluation failure affecting one loop or one selected repository; sibling evaluations
 * continue.
 */
export const ScheduleFailure = Schema.Union([
  ScheduleAgentFailure,
  ScheduleCronFailure,
  ScheduleTickFailure,
]);

/**
 * A schedule evaluation failure affecting one loop or one selected repository; sibling evaluations
 * continue.
 */
export type ScheduleFailure = typeof ScheduleFailure.Type;
