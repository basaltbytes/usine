import {
  Environment,
  ObjectField,
  ObjectType,
  TypeReference,
  Variable,
} from "@usine/core/expression";
import { StreamName } from "@usine/core/plugin";
import type { StreamDescriptor } from "@usine/plugin/stream";
import { Cron as EffectCron, DateTime, Effect, Option, Result, Schema } from "effect";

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

/** The settings of a schedule loop's trigger. */
export const ScheduleSettings = Schema.Struct({
  /** The five-field cron expression that determines scheduled ticks. */
  cron: Cron,
  /** The time zone for the cron expression; decoding defaults to `UTC`. */
  tz: TimeZone.pipe(Schema.withDecodingDefaultKey(Effect.succeed("UTC"))),
});

export type ScheduleSettings = typeof ScheduleSettings.Type;

const objectType = (name: string, fields: ReadonlyArray<string>): ObjectType =>
  ObjectType.make({
    name,
    fields: fields.map((field) =>
      ObjectField.make({ name: field, type: TypeReference.make("string") }),
    ),
  });

/**
 * The CEL environment of the schedule stream; `item.tick` has `scheduledAt`, `scheduledAtLocal`,
 * `cron`, and `tz`.
 */
const scheduleEnvironment = Environment.make({
  types: [
    objectType("Tick", ["scheduledAt", "scheduledAtLocal", "cron", "tz"]),
    ObjectType.make({
      name: "SchedulePayload",
      fields: [ObjectField.make({ name: "tick", type: TypeReference.make("Tick") })],
    }),
  ],
  variables: [Variable.make({ name: "item", type: TypeReference.make("SchedulePayload") })],
});

/**
 * One event per selected repository at each cron time. After downtime, produces only the latest
 * missed tick.
 */
export const scheduleStream: StreamDescriptor<ScheduleSettings> = {
  name: StreamName.make("schedule"),
  label: "schedule",
  settings: ScheduleSettings,
  settingFields: [
    { key: "cron", label: "Cron", default: "0 9 * * *" },
    { key: "tz", label: "Time zone", default: "UTC" },
  ],
  environment: scheduleEnvironment,
  condition: "required",
  subject: "none",
  labels: false,
  pullRequest: false,
  backfill: false,
  // A schedule loop can push a pull request that CI checks, but has no item to label.
  loopKeys: ["ci"],
};

/** The streams of the bundled `schedule` plugin. */
export const scheduleStreams: ReadonlyArray<StreamDescriptor> = [scheduleStream];
