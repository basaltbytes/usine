import { Migrator, SqlClient } from "effect/sql";
import { getTableName } from "drizzle-orm";
import { Array as Arr, DateTime, Effect, Layer, Option, Schema } from "effect";

import { LoadedInstance } from "../../instance/instance.ts";
import { ConfigParser } from "../../parser.ts";
import { ConfigFileError, InstancePath } from "../../file.ts";
import { migrateProjects } from "../../project/operations.ts";
import { commit, configurationWarnings, validateConfiguration } from "../commit.ts";
import { configurationDiff, configurationEntities } from "../entities.ts";
import {
  mergedChanges,
  projectLabelMessage,
  projectLabelUpgrade,
  type ProjectLabelUpgrade,
  removedKeyUpgrades,
  retiredLoops,
  upgradeMessage,
} from "../upgrade.ts";
import {
  Configuration,
  ConfigurationEntity,
  ConfigurationInvalid,
  ConfigurationRevision,
  ConfigurationRevisionNumber,
  ConfigurationStoreError,
  isInstanceLabel,
} from "../model.ts";
import { ConfigurationStore, type ConfigurationCommit } from "../store.ts";
import { watchRevisions } from "../watch.ts";
import { migrations } from "./migrations.ts";
import { configurationEntitiesTable, configurationRevisionsTable } from "./schema.ts";

const EntityJson = ConfigurationEntity.pipe(Schema.toCodecJson, Schema.fromJsonString);
const RevisionJson = ConfigurationRevision.pipe(Schema.toCodecJson, Schema.fromJsonString);
const Row = Schema.Struct({ value: Schema.String });
const entityTable = getTableName(configurationEntitiesTable);
const revisionTable = getTableName(configurationRevisionsTable);

const KEPT_STORED_VALUES = "Kept stored values; the upgraded configuration is invalid";

/**
 * The message of a label of an earlier version that the store could not move into a project when
 * it opened, in a read that fails for it.
 */
export const UNMOVED_LABEL_MESSAGE = `This label of an earlier version was not moved into a project when usine started. The other problems of this read, if it has any, and the log line "${KEPT_STORED_VALUES}" at startup name the cause`;

/**
 * Provides a configuration store using the application's `SqlClient` and `ConfigParser`. Applies
 * embedded migrations with a separate ledger and commits revisions and entity values in one
 * transaction.
 */
export const sqliteConfigurationLayer = Layer.effect(
  ConfigurationStore,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const parser = yield* ConfigParser;
    const failure = (operation: string) => (cause: unknown) =>
      ConfigurationStoreError.make({ operation, cause });
    yield* Migrator.make({})({
      table: "usine_configuration_migrations",
      loader: Migrator.fromRecord(
        Object.fromEntries(
          migrations.map(([name, statements]) => [
            name,
            Effect.forEach(statements, (statement) => sql.unsafe(statement), { discard: true }),
          ]),
        ),
      ),
    }).pipe(Effect.mapError(failure("migrate configuration")));

    const revisionsAfter = Effect.fn("ConfigurationStore.revisionsAfter")(
      function* (number: ConfigurationRevisionNumber) {
        const rows =
          yield* sql`SELECT value FROM ${sql(revisionTable)} WHERE number > ${number} ORDER BY number`;
        return yield* Effect.forEach(rows, (row) =>
          Schema.decodeUnknownEffect(Row)(row).pipe(
            Effect.flatMap(({ value }) => Schema.decodeEffect(RevisionJson)(value)),
          ),
        );
      },
      Effect.mapError(failure("read revisions")),
    );

    const latestRevision = Effect.gen(function* () {
      const rows =
        yield* sql`SELECT number FROM ${sql(revisionTable)} ORDER BY number DESC LIMIT 1`;
      const row = rows[0];
      if (row === undefined) return Option.none<ConfigurationRevisionNumber>();
      const { number } = yield* Schema.decodeUnknownEffect(
        Schema.Struct({ number: ConfigurationRevisionNumber }),
      )(row);
      return Option.some(number);
    });

    const storedEntities = Effect.gen(function* () {
      const stored = yield* sql`SELECT value FROM ${sql(entityTable)} ORDER BY position`;
      return yield* Effect.forEach(stored, (entry) =>
        Schema.decodeUnknownEffect(Row)(entry).pipe(
          Effect.flatMap(({ value }) => Schema.decodeEffect(EntityJson)(value)),
        ),
      );
    });

    // Rewrites stored values that the current rules reject or ignore, in one recorded revision.
    yield* Effect.gen(function* () {
      const latest = yield* latestRevision;
      if (Option.isNone(latest)) return;
      const entities = yield* storedEntities;
      const upgrades = removedKeyUpgrades(entities);
      const instanceLabels = entities.filter(({ key, value }) => isInstanceLabel(key, value));
      if (upgrades.length === 0 && instanceLabels.length === 0) return;
      const upgraded = new Map(upgrades.map(({ change }) => [change.key.key, change.after]));
      const retired = retiredLoops(entities);
      const withoutLabels = retired.kept
        .filter(({ key, value }) => !isInstanceLabel(key, value))
        .map((entity) =>
          Option.match(upgraded.get(entity.key.key) ?? Option.none(), {
            onNone: () => entity,
            onSome: (value) => ConfigurationEntity.make({ key: entity.key, value }),
          }),
        );
      // The labels of an earlier version belong to no project, so validation reads the
      // configuration without them, and then with their copies in the projects.
      const moved = yield* Effect.gen(function* () {
        const stored = yield* validateConfiguration(parser, withoutLabels);
        if (instanceLabels.length === 0)
          return { changes: [], labels: Option.none<ProjectLabelUpgrade>(), projects: false };
        // A version 1 configuration has no project yet. Its labels go into the projects that
        // its repositories become, in the same revision.
        const projects = stored.config.version === 1 && stored.config.repos.length > 0;
        const migrated = projects ? yield* Effect.fromResult(migrateProjects(stored)) : stored;
        const instance = projects
          ? LoadedInstance.make({
              ...migrated,
              warnings: yield* configurationWarnings(parser, migrated.config, migrated.loops),
            })
          : stored;
        const labels = projectLabelUpgrade(
          instanceLabels,
          instance,
          retired.quarantined.map(({ entity }) => entity),
        );
        const changes = [
          ...configurationDiff(configurationEntities(stored), configurationEntities(instance)),
          ...labels.changes,
        ];
        const after = new Map(
          [...configurationEntities(stored), ...instanceLabels].map((entity) => [
            entity.key.key,
            entity,
          ]),
        );
        for (const { key, after: value } of changes)
          if (Option.isSome(value))
            after.set(key.key, ConfigurationEntity.make({ key, value: value.value }));
          else after.delete(key.key);
        yield* validateConfiguration(parser, [...after.values()]);
        return { changes, labels: Option.some(labels), projects };
      }).pipe(
        Effect.asSome,
        Effect.catchTag("ConfigurationInvalid", ({ problems }) =>
          Effect.logWarning(KEPT_STORED_VALUES, {
            entities: [
              ...upgrades.map(({ change }) => change.key.key),
              ...instanceLabels.map(({ key }) => key.key),
            ],
            problems: problems.map(({ file, message }) => `${file}: ${message}`),
          }).pipe(Effect.as(Option.none())),
        ),
      );
      if (Option.isNone(moved)) return;
      const { labels } = moved.value;
      // One change for each entity: a copy can take the identifier of an instance label.
      const changes = mergedChanges([
        ...upgrades.map(({ change }) => change),
        ...moved.value.changes,
      ]);
      const revision = ConfigurationRevision.make({
        number: ConfigurationRevisionNumber.make(latest.value + 1),
        actor: Option.none(),
        time: yield* DateTime.now,
        message: Option.some(
          [
            ...(upgrades.length === 0 ? [] : [upgradeMessage(upgrades)]),
            ...(moved.value.projects ? ["Migrated repositories and loops to projects"] : []),
            ...Option.match(labels, {
              onNone: () => [],
              onSome: (upgrade) => [projectLabelMessage(upgrade)],
            }),
          ].join(". "),
        ),
        changes,
      });
      const value = yield* Schema.encodeEffect(RevisionJson)(revision);
      yield* sql`INSERT INTO ${sql(revisionTable)} ${sql.insert({ number: revision.number, value })}`;
      // Every removal comes before the first insert, which can reuse a removed key.
      for (const { key, after } of changes)
        if (Option.isNone(after))
          yield* sql`DELETE FROM ${sql(entityTable)} WHERE key = ${key.key}`;
      const last = yield* sql<{
        readonly position: number | null;
      }>`SELECT MAX(position) AS position FROM ${sql(entityTable)}`;
      let position = last[0]?.position ?? 0;
      for (const change of changes) {
        if (Option.isNone(change.after)) continue;
        const encoded = yield* Schema.encodeEffect(EntityJson)(
          ConfigurationEntity.make({ key: change.key, value: change.after.value }),
        );
        if (Option.isSome(change.before))
          yield* sql`UPDATE ${sql(entityTable)} SET value = ${encoded} WHERE key = ${change.key.key}`;
        else {
          position += 1;
          yield* sql`INSERT INTO ${sql(entityTable)} ${sql.insert({ key: change.key.key, position, value: encoded })}`;
        }
      }
      for (const { change, removed } of upgrades)
        yield* Effect.logInfo("Removed stored keys that usine ignores", {
          revision: revision.number,
          entity: change.key.key,
          removed,
        });
      if (moved.value.projects)
        yield* Effect.logInfo("Migrated repositories and loops to projects", {
          revision: revision.number,
        });
      for (const { label, projects } of Option.match(labels, {
        onNone: () => [],
        onSome: (upgrade) => upgrade.moved,
      }))
        yield* Effect.logInfo("Moved a declared label into projects", {
          revision: revision.number,
          label,
          projects,
        });
      for (const label of Option.match(labels, {
        onNone: () => [],
        onSome: (upgrade) => upgrade.dropped,
      }))
        yield* Effect.logWarning(
          "Removed a declared label: a label belongs to a project, and this instance has none",
          { revision: revision.number, label },
        );
    }).pipe(
      sql.withTransaction,
      Effect.provideService(SqlClient.BeginTransaction, "BEGIN IMMEDIATE"),
      Effect.mapError(failure("upgrade stored values")),
      Effect.withSpan("ConfigurationStore.upgradeStoredValues"),
    );

    const read = Effect.gen(function* () {
      const latest = yield* latestRevision;
      if (Option.isNone(latest)) return Configuration.empty;
      const entities = yield* storedEntities;
      const { kept, quarantined } = retiredLoops(entities);
      const instance = yield* validateConfiguration(parser, kept).pipe(
        // The upgrade at startup left instance labels in place: say so before the problems.
        Effect.mapError((invalid) => {
          const unmoved = kept.filter(({ key, value }) => isInstanceLabel(key, value));
          return Arr.isArrayNonEmpty(unmoved)
            ? ConfigurationInvalid.make({
                problems: [
                  ...Arr.map(unmoved, ({ key }) =>
                    ConfigFileError.make({
                      file: InstancePath.make(key.key),
                      stage: "schema",
                      expression: Option.none(),
                      message: UNMOVED_LABEL_MESSAGE,
                    }),
                  ),
                  ...invalid.problems.filter(
                    ({ file }) => !unmoved.some(({ key }) => key.key === file),
                  ),
                ],
              })
            : invalid;
        }),
      );
      for (const { file, error } of quarantined)
        yield* Effect.logWarning(
          "Quarantined a stored loop that the current rules reject; rewrite it as the message says",
          { file, message: error.message },
        );
      return Configuration.make({
        number: latest.value,
        instance: Option.some(
          LoadedInstance.make({
            ...instance,
            quarantinedLoops: [...instance.quarantinedLoops, ...quarantined],
          }),
        ),
      });
    });

    return ConfigurationStore.of({
      read: read.pipe(
        sql.withTransaction,
        Effect.mapError(failure("read configuration")),
        Effect.withSpan("ConfigurationStore.read"),
      ),
      list: Effect.fn("ConfigurationStore.list")(function* (entity) {
        const revisions = yield* revisionsAfter(ConfigurationRevisionNumber.make(0));
        return revisions.filter(
          (revision) =>
            Option.isNone(entity) ||
            revision.changes.some(({ key }) => key.key === entity.value.key),
        );
      }),
      revision: Effect.fn("ConfigurationStore.revision")(
        function* (number) {
          const rows = yield* sql`SELECT value FROM ${sql(revisionTable)} WHERE number = ${number}`;
          const row = rows[0];
          if (row === undefined) return Option.none();
          const { value } = yield* Schema.decodeUnknownEffect(Row)(row);
          const revision = yield* Schema.decodeEffect(RevisionJson)(value);
          return Option.some(revision);
        },
        Effect.mapError(failure("read revision")),
      ),
      commit: Effect.fn("ConfigurationStore.commit")(
        function* (request: ConfigurationCommit) {
          yield* Effect.annotateCurrentSpan({ expectedRevision: request.expected });
          const revision = yield* Effect.gen(function* () {
            const current = yield* read.pipe(
              Effect.mapError(failure("read configuration for commit")),
            );

            const result = yield* commit(parser, current, request.expected, request.changes, {
              actor: request.actor,
              message: request.message,
              time: yield* DateTime.now,
            });
            const value = yield* Schema.encodeEffect(RevisionJson)(result.revision).pipe(
              Effect.mapError(failure("encode revision")),
            );
            yield* sql`INSERT INTO ${sql(revisionTable)} ${sql.insert({ number: result.revision.number, value: value })}`;
            for (const change of result.revision.changes) {
              if (Option.isNone(change.after))
                yield* sql`DELETE FROM ${sql(entityTable)} WHERE key = ${change.key.key}`;
            }
            const entities = Option.match(result.configuration.instance, {
              onNone: () => [],
              onSome: configurationEntities,
            });
            yield* Effect.forEach(
              entities,
              (entity, position) =>
                Effect.gen(function* () {
                  const encoded = yield* Schema.encodeEffect(EntityJson)(entity).pipe(
                    Effect.mapError(failure("encode entity")),
                  );
                  yield* sql`INSERT INTO ${sql(entityTable)} ${sql.insert({ key: entity.key.key, position, value: encoded })}
            ON CONFLICT(key) DO UPDATE SET position = excluded.position, value = excluded.value`;
                }),
              { discard: true },
            );
            return result.revision;
          }).pipe(
            sql.withTransaction,
            Effect.provideService(SqlClient.BeginTransaction, "BEGIN IMMEDIATE"),
            Effect.catchTag("SqlError", (cause) =>
              cause.pipe(failure("commit configuration"), Effect.fail),
            ),
          );
          yield* Effect.logInfo("Configuration revision committed", {
            revision: revision.number,
            changes: revision.changes.length,
          });
          return revision;
        },
        Effect.tapError((error) =>
          Effect.logWarning("Configuration commit refused", { errorTag: error._tag }),
        ),
      ),
      changes: (number) => watchRevisions(number, revisionsAfter),
    });
  }),
);
