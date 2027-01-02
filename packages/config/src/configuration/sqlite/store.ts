import { Migrator, SqlClient } from "effect/sql";
import { getTableName } from "drizzle-orm";
import { Array as Arr, DateTime, Effect, Layer, Option, Schema } from "effect";

import { UsineConfig } from "../../factory.ts";
import { LoadedInstance } from "../../instance/instance.ts";
import { ConfigParser } from "../../parser.ts";
import { ConfigFileError, InstancePath } from "../../file.ts";
import { commit, validateConfiguration, validateStoredConfiguration } from "../commit.ts";
import { configurationEntities, quarantinedStoredLoops, storedEntities } from "../entities.ts";
import {
  EFFORT_UPGRADE_MESSAGE,
  effortUpgrade,
  mergedChanges,
  OPTIONS_UPGRADE_MESSAGE,
  optionsUpgrade,
  projectLabelMessage,
  projectLabelUpgrade,
  type ProjectLabelUpgrade,
  movesGitHubSettings,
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
import { RuleSaver, ConfigurationStore, type ConfigurationCommit } from "../store.ts";
import { watchRevisions } from "../watch.ts";
import { migrations } from "./migrations.ts";
import { configurationEntitiesTable, configurationRevisionsTable } from "./schema.ts";

const EntityJson = ConfigurationEntity.pipe(Schema.toCodecJson, Schema.fromJsonString);
const RevisionJson = ConfigurationRevision.pipe(Schema.toCodecJson, Schema.fromJsonString);
const Row = Schema.Struct({ value: Schema.String });
const entityTable = getTableName(configurationEntitiesTable);
const revisionTable = getTableName(configurationRevisionsTable);

/** The migration ledger of the configuration tables. */
export const configurationLedger = {
  table: "usine_configuration_migrations",
  migrations: migrations.map(([name]) => name),
};

/** The ledger of the upgrades of stored configuration values that run once. */
export const configurationUpgradeLedger = {
  table: "usine_configuration_upgrades",
  migrations: ["1_efforts", "2_options"],
} as const;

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
      table: configurationLedger.table,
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

    const readEntities = Effect.gen(function* () {
      const stored = yield* sql`SELECT value FROM ${sql(entityTable)} ORDER BY position`;
      return yield* Effect.forEach(stored, (entry) =>
        Schema.decodeUnknownEffect(Row)(entry).pipe(
          Effect.flatMap(({ value }) => Schema.decodeEffect(EntityJson)(value)),
        ),
      );
    });

    /** Writes `revision`, which an upgrade of the stored values makes, and its entity values. */
    const recordUpgrade = Effect.fnUntraced(function* (revision: ConfigurationRevision) {
      const value = yield* Schema.encodeEffect(RevisionJson)(revision);
      yield* sql`INSERT INTO ${sql(revisionTable)} ${sql.insert({ number: revision.number, value })}`;
      // Every removal comes before the first insert, which can reuse a removed key.
      for (const { key, after } of revision.changes)
        if (Option.isNone(after))
          yield* sql`DELETE FROM ${sql(entityTable)} WHERE key = ${key.key}`;
      const last = yield* sql<{
        readonly position: number | null;
      }>`SELECT MAX(position) AS position FROM ${sql(entityTable)}`;
      // Stryker disable next-line OptionalChaining: MAX always returns one row. The check only narrows the type.
      let position = last[0]?.position ?? 0;
      for (const change of revision.changes) {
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
    });

    /** Records the changes that `upgrade` makes to the stored brains in one revision. */
    // Stryker disable next-line StringLiteral: The span name only labels traces of the upgrade.
    const upgradeBrains = Effect.fn("ConfigurationStore.upgradeBrains")(function* (upgrade: {
      /** What the upgrade rewrites, as the log names it. */
      readonly name: string;
      readonly changes: typeof optionsUpgrade;
      readonly message: string;
    }) {
      yield* Effect.annotateCurrentSpan({ upgrade: upgrade.name });
      const skipped = "Skipping a one-time upgrade of stored brains";
      const latest = yield* latestRevision;
      if (Option.isNone(latest))
        return yield* Effect.logInfo(skipped, {
          upgrade: upgrade.name,
          reason: "the store has no configuration",
        });
      yield* Effect.annotateCurrentSpan({ revision: latest.value });
      const entities = yield* readEntities;
      const changes = upgrade.changes(entities);
      if (changes.length === 0)
        return yield* Effect.logInfo(skipped, {
          upgrade: upgrade.name,
          reason: "no stored brain needs it",
          revision: latest.value,
        });
      const revision = ConfigurationRevision.make({
        number: ConfigurationRevisionNumber.make(latest.value + 1),
        actor: Option.none(),
        time: yield* DateTime.now,
        message: Option.some(upgrade.message),
        changes,
      });
      yield* Effect.annotateCurrentSpan({ revision: revision.number });
      yield* recordUpgrade(revision);
      yield* Effect.logInfo("Upgraded the stored brains", {
        upgrade: upgrade.name,
        revision: revision.number,
        entities: changes.map(({ key }) => key.key),
      });
    });
    // Each step runs once per database, unlike the upgrade below: a later save keeps an effort as
    // written.
    yield* Migrator.make({})({
      table: configurationUpgradeLedger.table,
      loader: Migrator.fromRecord({
        "1_efforts": upgradeBrains({
          name: "sent efforts",
          changes: effortUpgrade,
          message: EFFORT_UPGRADE_MESSAGE,
        }),
        "2_options": upgradeBrains({
          name: "options",
          changes: optionsUpgrade,
          message: OPTIONS_UPGRADE_MESSAGE,
        }),
      } satisfies Record<
        (typeof configurationUpgradeLedger.migrations)[number],
        Effect.Effect<unknown, unknown, unknown>
      >),
    }).pipe(Effect.mapError(failure("upgrade stored brains")));

    // Rewrites stored values that the current rules reject or ignore, in one recorded revision.
    yield* Effect.gen(function* () {
      const latest = yield* latestRevision;
      if (Option.isNone(latest)) return;
      const entities = yield* readEntities;
      const upgrades = removedKeyUpgrades(entities);
      const instanceLabels = entities.filter(({ key, value }) => isInstanceLabel(key, value));
      if (upgrades.length === 0 && instanceLabels.length === 0) return;
      const upgraded = new Map(upgrades.map(({ change }) => [change.key.key, change.after]));
      const retired = retiredLoops(entities, parser);
      const quarantined = retired.quarantined.map(({ entity }) => entity);
      // An upgrade can add an entity, such as the `github` plugin's entry.
      const added = upgrades.flatMap(({ change }) =>
        Option.isNone(change.before) && Option.isSome(change.after)
          ? [ConfigurationEntity.make({ key: change.key, value: change.after.value })]
          : [],
      );
      const withoutLabels = [
        ...retired.kept
          .filter(({ key, value }) => !isInstanceLabel(key, value))
          .map((entity) =>
            Option.match(upgraded.get(entity.key.key) ?? Option.none(), {
              onNone: () => entity,
              onSome: (value) => ConfigurationEntity.make({ key: entity.key, value }),
            }),
          ),
        ...added,
      ];
      // The labels of an earlier version belong to no project, so validation reads the
      // configuration without them, and then with their copies in the projects.
      const moved = yield* Effect.gen(function* () {
        // The read quarantines the invalid loops, so they don't stop the upgrade.
        const { instance: stored } = yield* validateStoredConfiguration(
          parser,
          withoutLabels,
          quarantined,
        );
        const withheld = [
          ...quarantined,
          ...quarantinedStoredLoops(stored).map(({ entity }) => entity),
        ];
        // A version 1 configuration has no project yet: its labels stay until the commit that
        // converts its repositories to projects, which moves them.
        if (instanceLabels.length === 0 || stored.config.version === 1)
          return {
            changes: [],
            labels: Option.none<ProjectLabelUpgrade>(),
            applied: upgrades,
          };
        const labels = projectLabelUpgrade(instanceLabels, stored, withheld);
        const { changes } = labels;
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
        yield* validateConfiguration(parser, [...after.values()], withheld);
        return { changes, labels: Option.some(labels), applied: upgrades };
      }).pipe(
        Effect.asSome,
        Effect.catchTag("ConfigurationInvalid", ({ problems }) => {
          // The parser refuses the GitHub keys in their old places on every read, so their move
          // is written even into a configuration that is invalid for another reason.
          const applied = upgrades.filter(movesGitHubSettings);
          return Effect.logWarning(KEPT_STORED_VALUES, {
            entities: [
              ...upgrades
                .filter((upgrade) => !applied.includes(upgrade))
                .map(({ change }) => change.key.key),
              ...instanceLabels.map(({ key }) => key.key),
            ],
            moved: applied.map(({ change }) => change.key.key),
            problems: problems.map(({ file, message }) => `${file}: ${message}`),
          }).pipe(
            Effect.as(
              applied.length === 0
                ? Option.none()
                : Option.some({
                    changes: [],
                    labels: Option.none<ProjectLabelUpgrade>(),
                    applied,
                  }),
            ),
          );
        }),
      );
      if (Option.isNone(moved)) return;
      const { labels, applied } = moved.value;
      // One change for each entity: a copy can take the identifier of an instance label.
      const changes = mergedChanges([
        ...applied.map(({ change }) => change),
        ...moved.value.changes,
      ]);
      if (changes.length === 0) return;
      const revision = ConfigurationRevision.make({
        number: ConfigurationRevisionNumber.make(latest.value + 1),
        actor: Option.none(),
        time: yield* DateTime.now,
        message: Option.some(
          [
            ...(applied.length === 0 ? [] : [upgradeMessage(applied)]),
            ...Option.match(labels, {
              onNone: () => [],
              onSome: (upgrade) => [projectLabelMessage(upgrade)],
            }),
          ].join(". "),
        ),
        changes,
      });
      yield* recordUpgrade(revision);
      for (const { change, removed, moved: movedKeys } of applied) {
        const entity = change.key.key;
        if (movedKeys.length > 0)
          yield* Effect.logInfo("Moved stored keys", {
            revision: revision.number,
            entity,
            moved: movedKeys,
          });
        if (removed.length > 0)
          yield* Effect.logInfo("Removed stored keys that usine ignores", {
            revision: revision.number,
            entity,
            removed,
          });
      }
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
      const entities = yield* readEntities;
      const { kept, quarantined: retired } = retiredLoops(entities, parser);
      const unmoved = kept.filter(({ key, value }) => isInstanceLabel(key, value));
      const unmovedProblems = unmoved.map(({ key }) =>
        ConfigFileError.make({
          file: InstancePath.make(key.key),
          stage: "schema",
          expression: Option.none(),
          message: UNMOVED_LABEL_MESSAGE,
        }),
      );
      const { instance, toleratedRefusals, refusedEntries } = yield* validateStoredConfiguration(
        parser,
        kept.filter(({ key, value }) => !isInstanceLabel(key, value)),
        retired.map(({ entity }) => entity),
      ).pipe(
        // The upgrade at startup left instance labels in place: say so before the problems.
        Effect.mapError((invalid) =>
          Arr.isArrayNonEmpty(unmovedProblems)
            ? ConfigurationInvalid.make({ problems: [...unmovedProblems, ...invalid.problems] })
            : invalid,
        ),
      );
      // A version 1 configuration keeps its instance labels, out of the snapshot, until the
      // commit that converts its repositories to projects.
      if (Arr.isArrayNonEmpty(unmovedProblems) && instance.config.version !== 1)
        return yield* ConfigurationInvalid.make({ problems: unmovedProblems });
      const quarantined = [...retired, ...instance.quarantinedLoops];
      for (const { file, error } of quarantined)
        yield* Effect.logWarning(
          "Quarantined a stored loop that the current rules reject; rewrite it as the message says",
          { file, message: error.message },
        );
      for (const { error, entity } of instance.quarantinedRules)
        yield* Effect.logWarning(
          "Quarantined a stored supervisor rule that validation rejects; it starts no turn",
          { entity: entity.key.key, message: error.message },
        );
      for (const { key, problems } of refusedEntries)
        yield* Effect.logWarning("Kept a stored plugin entry that its plugin refuses", {
          entity: key,
          problems: problems.flatMap(({ details }) =>
            // Stryker disable next-line ArrayDeclaration: Each problem of an entry has details. The default only narrows the type.
            (details ?? []).map(({ path, message }) => `${path.join(".")}: ${message}`),
          ),
        });
      for (const { agent, worker, problem } of toleratedRefusals)
        yield* Effect.logWarning(
          "Loaded a stored agent whose model the harness rejects; usine refuses every save until you change its model or harness, or remove it",
          { revision: latest.value, agent, worker, message: problem.message },
        );
      return Configuration.make({
        number: latest.value,
        instance: Option.some(LoadedInstance.make({ ...instance, quarantinedLoops: quarantined })),
      });
    });

    /**
     * Returns `committed` with the move of the instance labels that the store kept for a version
     * 1 configuration, when the commit gave it projects: the labels go into the projects in the
     * same revision.
     */
    const withInstanceLabels = Effect.fnUntraced(function* (
      committed: Effect.Success<ReturnType<typeof commit>>,
    ) {
      const { instance } = committed.configuration;
      if (Option.isNone(instance) || instance.value.config.version === 1) return committed;
      const stored = yield* readEntities;
      const instanceLabels = stored.filter(({ key, value }) => isInstanceLabel(key, value));
      if (instanceLabels.length === 0) return committed;
      const quarantined = quarantinedStoredLoops(instance.value).map(({ entity }) => entity);
      const labels = projectLabelUpgrade(instanceLabels, instance.value, quarantined);
      const moved = yield* validateConfiguration(
        parser,
        [
          ...configurationEntities(instance.value),
          ...labels.changes.flatMap(({ key, after }) =>
            Option.match(after, {
              onNone: () => [],
              onSome: (value) => [ConfigurationEntity.make({ key, value })],
            }),
          ),
        ],
        quarantined,
      );
      for (const { label, projects } of labels.moved)
        yield* Effect.logInfo("Moved a declared label into projects", {
          revision: committed.revision.number,
          label,
          projects,
        });
      for (const label of labels.dropped)
        yield* Effect.logWarning(
          "Removed a declared label: a label belongs to a project, and this instance has none",
          { revision: committed.revision.number, label },
        );
      return {
        configuration: Configuration.make({
          number: committed.configuration.number,
          instance: Option.some(
            LoadedInstance.make({
              ...moved,
              quarantinedLoops: instance.value.quarantinedLoops,
              quarantinedRules: instance.value.quarantinedRules,
            }),
          ),
        }),
        revision: ConfigurationRevision.make({
          ...committed.revision,
          message: Option.some(
            [...Option.toArray(committed.revision.message), projectLabelMessage(labels)].join(". "),
          ),
          changes: mergedChanges([...committed.revision.changes, ...labels.changes]),
        }),
      };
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

            const committed = yield* commit(parser, current, request.expected, request.changes, {
              actor: request.actor,
              saver: request.changes.some(({ key }) => key.kind === "rule")
                ? yield* RuleSaver
                : undefined,
              message: request.message,
              time: yield* DateTime.now,
            });
            const result = yield* withInstanceLabels(committed).pipe(
              Effect.mapError(failure("move stored labels in commit")),
            );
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
              onSome: storedEntities,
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

/**
 * Reads the stored `plugin` entities without validating the configuration, for the plugin loader,
 * which runs before the parser that validates it exists. Returns `None` while the store holds no
 * revision, such as before the first import.
 */
export const storedPluginEntities = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tables =
    yield* sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${revisionTable}`;
  if (tables.length === 0) return Option.none<ReadonlyArray<ConfigurationEntity>>();
  const revisions = yield* sql`SELECT number FROM ${sql(revisionTable)} LIMIT 1`;
  if (revisions.length === 0) return Option.none<ReadonlyArray<ConfigurationEntity>>();
  const rows =
    yield* sql`SELECT value FROM ${sql(entityTable)} WHERE key LIKE 'plugin:%' ORDER BY position`;
  const entities = yield* Effect.forEach(rows, (row) =>
    Schema.decodeUnknownEffect(Row)(row).pipe(
      Effect.flatMap(({ value }) => Schema.decodeEffect(EntityJson)(value)),
    ),
  );
  return Option.some<ReadonlyArray<ConfigurationEntity>>(entities);
}).pipe(
  Effect.mapError((cause) =>
    ConfigurationStoreError.make({ operation: "read stored plugin entries", cause }),
  ),
  Effect.withSpan("ConfigurationStore.storedPluginEntities"),
);

const readChannelOperation = "read stored upgrade channel";

/** Reads the upgrade channel without initializing or migrating the configuration store. */
export const storedUpgradeChannel = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`SELECT value FROM ${sql(entityTable)} WHERE key = 'settings:instance'`;
  const row = yield* Schema.decodeUnknownEffect(Row)(rows[0]);
  const entity = yield* Schema.decodeEffect(EntityJson)(row.value);
  const { settings } = yield* Schema.decodeUnknownEffect(
    Schema.Struct({ settings: UsineConfig.fields.settings }),
  )(entity.value);
  return settings.upgradeChannel;
}).pipe(
  Effect.mapError((cause) =>
    ConfigurationStoreError.make({ operation: readChannelOperation, cause }),
  ),
  Effect.withSpan(readChannelOperation),
);
