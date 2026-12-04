import { Migrator, SqlClient } from "effect/sql";
import { getTableName } from "drizzle-orm";
import { DateTime, Effect, Layer, Option, Schema } from "effect";

import { LoadedInstance } from "../../instance/instance.ts";
import { ConfigParser } from "../../parser.ts";
import { commit, validateConfiguration } from "../commit.ts";
import { configurationEntities } from "../entities.ts";
import {
  isInstanceLabel,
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
  type ConfigurationInvalid,
  ConfigurationRevision,
  ConfigurationRevisionNumber,
  ConfigurationStoreError,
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
      const withoutLabels = retiredLoops(entities)
        .kept.filter(({ key, value }) => !isInstanceLabel(key, value))
        .map((entity) =>
          Option.match(upgraded.get(entity.key.key) ?? Option.none(), {
            onNone: () => entity,
            onSome: (value) => ConfigurationEntity.make({ key: entity.key, value }),
          }),
        );
      const kept = (problems: ConfigurationInvalid["problems"]) =>
        Effect.logWarning("Kept stored values; the upgraded configuration is invalid", {
          entities: [
            ...upgrades.map(({ change }) => change.key.key),
            ...instanceLabels.map(({ key }) => key.key),
          ],
          problems: problems.map(({ file, message }) => `${file}: ${message}`),
        }).pipe(Effect.as(Option.none<ProjectLabelUpgrade>()));
      // The labels of an earlier version belong to no project, so validation reads the
      // configuration without them, and then with their copies in the projects.
      const labels = yield* validateConfiguration(parser, withoutLabels).pipe(
        Effect.map((instance) => projectLabelUpgrade(instanceLabels, instance)),
        Effect.tap(({ changes }) =>
          validateConfiguration(parser, [
            ...withoutLabels,
            ...changes.flatMap(({ key, after }) =>
              Option.match(after, {
                onNone: () => [],
                onSome: (value) => [ConfigurationEntity.make({ key, value })],
              }),
            ),
          ]),
        ),
        Effect.asSome,
        Effect.catchTag("ConfigurationInvalid", ({ problems }) => kept(problems)),
      );
      if (Option.isNone(labels)) return;
      const changes = [...upgrades.map(({ change }) => change), ...labels.value.changes];
      const revision = ConfigurationRevision.make({
        number: ConfigurationRevisionNumber.make(latest.value + 1),
        actor: Option.none(),
        time: yield* DateTime.now,
        message: Option.some(
          [
            ...(upgrades.length === 0 ? [] : [upgradeMessage(upgrades)]),
            ...(instanceLabels.length === 0 ? [] : [projectLabelMessage(labels.value)]),
          ].join(". "),
        ),
        changes,
      });
      const value = yield* Schema.encodeEffect(RevisionJson)(revision);
      yield* sql`INSERT INTO ${sql(revisionTable)} ${sql.insert({ number: revision.number, value })}`;
      const last = yield* sql<{
        readonly position: number | null;
      }>`SELECT MAX(position) AS position FROM ${sql(entityTable)}`;
      let position = last[0]?.position ?? 0;
      for (const change of changes) {
        if (Option.isNone(change.after)) {
          yield* sql`DELETE FROM ${sql(entityTable)} WHERE key = ${change.key.key}`;
          continue;
        }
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
      for (const { label, projects } of labels.value.moved)
        yield* Effect.logInfo("Moved a declared label into projects", {
          revision: revision.number,
          label,
          projects,
        });
      for (const label of labels.value.dropped)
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
      const instance = yield* validateConfiguration(parser, kept);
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
