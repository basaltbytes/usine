import type { Environment } from "@usine/core/expression";
import type { StreamName } from "@usine/core/plugin";
import { Schema } from "effect";

/** One setting of a stream that the loop editor shows, with the value a new loop starts with. */
export const SettingField = Schema.Struct({
  /** The key of the setting in the trigger, such as `cron`. */
  key: Schema.NonEmptyString,
  label: Schema.NonEmptyString,
  default: Schema.Json,
});

export type SettingField = typeof SettingField.Type;

/**
 * When a loop on the stream needs an `if` condition: `required` always, `unless-labels` unless
 * it sets `label`.
 */
export const StreamCondition = Schema.Literals(["required", "unless-labels"]);

export type StreamCondition = typeof StreamCondition.Type;

/** What an event of the stream is about: an `item` of the tool, or `none`, as a schedule tick. */
export const StreamSubject = Schema.Literals(["item", "none"]);

export type StreamSubject = typeof StreamSubject.Type;

/** A key that a loop on the stream may set beside its trigger. */
export const LoopKey = Schema.Literals(["labels", "ci", "check"]);

export type LoopKey = typeof LoopKey.Type;

/**
 * A stream of trigger events that a plugin declares, as data: it holds no function, so the server
 * reads it, sends it to a client, or stores it without running plugin code.
 */
export interface StreamDescriptor<Settings = unknown> {
  /** `<plugin>.<stream>`, such as `github.issue`; the `schedule` plugin's stream is `schedule`. */
  readonly name: StreamName;
  readonly label: string;
  /** The schema of the settings that a loop's trigger holds beside the core's keys. */
  readonly settings: Schema.Codec<Settings, Schema.JsonObject>;
  readonly settingFields: ReadonlyArray<SettingField>;
  /** The CEL environment of a loop's `if` and prompt; the core adds `repo`. */
  readonly environment: Environment;
  readonly condition: StreamCondition;
  readonly subject: StreamSubject;
  /** Whether items carry labels; the source then provides the `labels` handler. */
  readonly labels: boolean;
  /** Whether items are pull requests of the repository they are observed in. */
  readonly pullRequest: boolean;
  /** What a loop gets when it doesn't set `backfill`: whether items that existed before it are evaluated. */
  readonly backfill: boolean;
  readonly loopKeys: ReadonlyArray<LoopKey>;
}
