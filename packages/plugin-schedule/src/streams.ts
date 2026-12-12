import {
  Environment,
  ObjectField,
  ObjectType,
  TypeReference,
  Variable,
} from "@usine/core/expression";
import { StreamName } from "@usine/core/plugin";
import type { StreamDescriptor } from "@usine/plugin/stream";
import { Cron, TimeZone } from "@usine/core/trigger";
import { Effect, Schema } from "effect";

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
  repository: "source",
  subject: "none",
  labels: false,
  pullRequest: false,
  backfill: false,
  // A schedule loop can push a pull request that CI checks, but has no item to label.
  loopKeys: ["ci"],
};

/** The streams of the `schedule` plugin. */
export const scheduleStreams: ReadonlyArray<StreamDescriptor> = [scheduleStream];
