import { type Brand, Option, Schema } from "effect";

/** The configuration entity categories that can change in a revision. */
export const ConfigurationEntityKind = Schema.Literals([
  "settings",
  "worker",
  "repository",
  "project",
  "label",
  "loop",
  "agent",
  "binding",
]);
export type ConfigurationEntityKind = typeof ConfigurationEntityKind.Type;

/**
 * An entity identifier within its kind; settings use `instance`, version 2 loops use
 * `project/loop`, and labels use `project/label`.
 */
export const ConfigurationEntityId = Schema.NonEmptyString.pipe(
  Schema.brand("ConfigurationEntityId"),
);
export type ConfigurationEntityId = typeof ConfigurationEntityId.Type;

/** The kind and identifier that uniquely identify one configuration entity. */
export class ConfigurationEntityKey extends Schema.Class<
  ConfigurationEntityKey,
  Brand.Brand<"@usine/config/configuration/entity/ConfigurationEntityKey">
>("@usine/config/ConfigurationEntityKey")({
  /** The entity category used to interpret its value. */
  kind: ConfigurationEntityKind,
  /** The identifier within the category; settings use `instance`. */
  identifier: ConfigurationEntityId,
}) {
  /** Returns `kind:identifier` for entity lookup and comparison. */
  get key(): string {
    return `${this.kind}:${this.identifier}`;
  }
}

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
