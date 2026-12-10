import { ConfigurationEntityKey } from "@usine/core/configuration";
import { type Brand, Option, Schema } from "effect";

export {
  ConfigurationEntityId,
  ConfigurationEntityKey,
  ConfigurationEntityKind,
} from "@usine/core/configuration";

/**
 * Values use the JSON codec of their entity schema. Settings use the singleton identifier
 * `instance`.
 */
export class ConfigurationEntity extends Schema.Class<
  ConfigurationEntity,
  Brand.Brand<"@usine/config/configuration/entity/ConfigurationEntity">
>("@usine/config/ConfigurationEntity")({
  /** The kind and identifier of this entity. */
  key: ConfigurationEntityKey,
  /** The entity's encoded JSON value, including parser defaults. */
  value: Schema.Json,
}) {}

const LabelValue = Schema.Struct({ name: Schema.String });

/**
 * Returns whether `value` under `key` is a label that an earlier version stored for the whole
 * instance: a `label` entity whose identifier is its label name, such as `ready` or `area/ui`. The
 * identifier of a project's label is longer than its name by the project.
 */
export const isInstanceLabel = (key: ConfigurationEntityKey, value: Schema.Json): boolean =>
  key.kind === "label" &&
  Option.exists(
    Schema.decodeUnknownOption(LabelValue)(value),
    ({ name }) => name === key.identifier,
  );

/**
 * Returns whether a change of `key` from `before` to `after` adds, edits, or removes an instance
 * label of an earlier version, and not a project's label with the same identifier.
 */
export const isInstanceLabelChange = ({
  key,
  before,
  after,
}: {
  readonly key: ConfigurationEntityKey;
  readonly before: Option.Option<Schema.Json>;
  readonly after: Option.Option<Schema.Json>;
}): boolean =>
  Option.exists(
    Option.orElse(after, () => before),
    (value) => isInstanceLabel(key, value),
  );
