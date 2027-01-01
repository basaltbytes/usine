import { Effect, Option, Schema } from "effect";
import { effortToOptions } from "../brain-form.ts";
import { ConfigFileError, InstancePath } from "../file.ts";
import {
  type ConfigParser,
  formatAgent,
  formatLoop,
  formatStoredLoop,
  parseLoopDraft,
} from "../parser.ts";
import { parseYamlDocument } from "../yaml/document.ts";
import { writeYaml } from "../yaml/writer.ts";
import { AgentJson, LoopJson } from "./entities.ts";
import { ConfigurationEntity, ConfigurationEntityKey, ConfigurationInvalid } from "./model.ts";
import { formatConfigurationForm } from "./forms.ts";
import { withoutRemovedKeys } from "./upgrade.ts";

/**
 * Formats `entity` as Markdown for an agent or loop, or YAML for other kinds. Invalid agent or
 * loop JSON fails with `ConfigurationInvalid`.
 */
export const formatConfigurationEntity = (
  entity: ConfigurationEntity,
): Effect.Effect<string, ConfigurationInvalid> => {
  const source =
    entity.key.kind === "agent"
      ? Schema.decodeEffect(AgentJson)(entity.value).pipe(Effect.map(formatAgent))
      : entity.key.kind === "loop"
        ? // Earlier versions stored an empty `outcomeLabels` in every loop, which usine ignores. A
          // loop with a non-empty list fails so that its revision shows the stored value.
          Schema.decodeEffect(LoopJson)(withoutRemovedKeys("loop", entity.value), {
            onExcessProperty: "error",
          }).pipe(Effect.map(formatLoop))
        : Effect.succeed(writeYaml(entity.value));
  return source.pipe(
    Effect.mapError((error) =>
      ConfigurationInvalid.make({
        problems: [ConfigFileError.fromSchema(InstancePath.make(entity.key.key), error)],
      }),
    ),
  );
};

/**
 * Returns the file of an agent that an earlier version stored with the `effort` of its brains, with
 * that key as stored, or `None` for any other value.
 */
const formatEarlierAgent = ({ key, value }: ConfigurationEntity): Option.Option<string> =>
  Option.gen(function* () {
    yield* Option.flatMap(effortToOptions(key.kind, value), Schema.decodeUnknownOption(AgentJson));
    const stored = yield* Schema.decodeUnknownOption(Schema.JsonObject)(
      withoutRemovedKeys(key.kind, value),
    );
    return formatConfigurationForm(key, stored);
  });

/**
 * Formats `entity` from a stored revision like `formatConfigurationEntity`. Writes an agent or loop
 * value that the current rules reject as YAML of its stored JSON.
 */
const formatStoredEntity = (entity: ConfigurationEntity): Effect.Effect<string> =>
  formatConfigurationEntity(entity).pipe(
    Effect.catchTag("ConfigurationInvalid", ({ problems }) =>
      Effect.logDebug("Stored configuration value no longer decodes; showing its stored JSON", {
        entity: entity.key.key,
        problems: problems.map(({ message }) => message),
      }).pipe(Effect.as(writeYaml(entity.value))),
    ),
  );

/**
 * Formats `entity` from a stored revision as its text then: an agent of an earlier version as its
 * file with the keys of that version, and any other value like `formatStoredEntity`.
 */
export const formatRevisionEntity = (entity: ConfigurationEntity): Effect.Effect<string> =>
  Option.match(formatEarlierAgent(entity), {
    onSome: Effect.succeed,
    onNone: () => formatStoredEntity(entity),
  });

/**
 * Formats the stored value of a quarantined loop as its loop file, without the rules that
 * quarantined it. Writes a value whose fields don't decode as YAML of its stored JSON.
 */
export const formatQuarantinedLoop = (entity: ConfigurationEntity): Effect.Effect<string> =>
  formatConfigurationEntity(entity).pipe(
    Effect.catchTag("ConfigurationInvalid", () =>
      Option.match(formatStoredLoop(entity.value), {
        onSome: Effect.succeed,
        onNone: () =>
          Effect.logInfo("Quarantined loop no longer decodes; showing its stored JSON", {
            entity: entity.key.key,
          }).pipe(Effect.as(writeYaml(entity.value))),
      }),
    ),
  );

/**
 * Parses `source` in the export format for `key`, using `parser` for agents. Loop expressions and
 * references require later validation; other kinds decode as YAML JSON. Parsing failures become
 * `ConfigurationInvalid`.
 */
export const parseConfigurationEntity = (
  parser: ConfigParser["Service"],
  key: ConfigurationEntityKey,
  source: string,
): Effect.Effect<ConfigurationEntity, ConfigurationInvalid> => {
  const file = InstancePath.make(`${key.kind}/${key.identifier}`);
  const value: Effect.Effect<Schema.Json, ConfigFileError | Schema.SchemaError> =
    key.kind === "agent"
      ? parser
          .parseAgentFile(InstancePath.make(`agents/${key.identifier}.md`), source)
          .pipe(Effect.flatMap(Schema.encodeEffect(AgentJson)))
      : key.kind === "loop"
        ? parseLoopDraft(InstancePath.make(`loops/${key.identifier}.md`), source).pipe(
            Effect.flatMap(Schema.encodeEffect(LoopJson)),
          )
        : parseYamlDocument(file, source).pipe(
            Effect.flatMap((document) =>
              Schema.decodeUnknownEffect(Schema.Json)(document.toJS()).pipe(
                Effect.mapError((error) =>
                  ConfigFileError.make({
                    file,
                    stage: "schema",
                    expression: Option.none(),
                    message: error.message,
                  }),
                ),
              ),
            ),
          );
  return value.pipe(
    Effect.mapBoth({
      onSuccess: (value) => ConfigurationEntity.make({ key, value }),
      onFailure: (problem) =>
        ConfigurationInvalid.make({
          problems: [
            Schema.is(ConfigFileError)(problem)
              ? problem
              : ConfigFileError.fromSchema(file, problem),
          ],
        }),
    }),
  );
};
