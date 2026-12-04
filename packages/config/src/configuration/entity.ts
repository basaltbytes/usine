import { type Brand, Schema } from "effect";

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
