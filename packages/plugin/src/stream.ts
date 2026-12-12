import type { Environment } from "@usine/core/expression";
import type { Schema } from "effect";

import type {
  StreamName,
  StreamRepository,
  SettingField,
  StreamCondition,
  StreamSubject,
  LoopKey,
} from "@usine/core/plugin";
export { SettingField, StreamCondition, StreamSubject, LoopKey } from "@usine/core/plugin";
export {
  Environment,
  ObjectField,
  ObjectType,
  TypeReference,
  Variable,
} from "@usine/core/expression";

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
  readonly repository: StreamRepository;
  readonly subject: StreamSubject;
  /** Whether items carry labels; the source then provides the `labels` handler. */
  readonly labels: boolean;
  /** Whether items are pull requests of the repository they are observed in. */
  readonly pullRequest: boolean;
  /** What a loop gets when it doesn't set `backfill`: whether items that existed before it are evaluated. */
  readonly backfill: boolean;
  readonly loopKeys: ReadonlyArray<LoopKey>;
}
