import { Cron as EffectCron, DateTime, Option, Result, Schema } from "effect";

/** The kind of payload a trigger evaluates: issue, pull request, or schedule. */
export const Stream = Schema.Literals(["issue", "pr", "schedule"]);
export type Stream = typeof Stream.Type;

// Uses the scheduler's Cron parser. `Cron.prev` and `Cron.next` can still fail for an expression
// that matches no date, such as `0 0 30 2 *`; the scheduler handles that per schedule.
const isFiveFieldCron = (value: string): boolean =>
  value.trim().split(/\s+/u).length === 5 && Result.isSuccess(EffectCron.parse(value));

/** A five-field cron expression, evaluated in the trigger's time zone. */
export const Cron = Schema.String.check(
  Schema.makeFilter(isFiveFieldCron, { message: "Expected a valid five-field cron expression" }),
).pipe(Schema.brand("Cron"));

export type Cron = typeof Cron.Type;

const isTimeZone = (value: string): boolean => Option.isSome(DateTime.zoneMakeNamed(value));

/** An IANA time-zone name used to interpret schedule ticks. */
export const TimeZone = Schema.String.check(
  Schema.makeFilter(isTimeZone, { message: "Expected an IANA time-zone name" }),
).pipe(Schema.brand("TimeZone"));

export type TimeZone = typeof TimeZone.Type;
