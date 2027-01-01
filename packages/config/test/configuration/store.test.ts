import { GitHubUserId } from "@usine/core/access";
import { PostedWithSession, TurnMember } from "@usine/core/conversation";
import { OperatorLogin } from "@usine/core/operator";
import { Harness } from "@usine/core/agent/brain";
import { sqliteTempDirectory } from "../../../../tooling/test/sqlite.mts";
import { NodeServices } from "@effect/platform-node";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { assert, describe, expect, it } from "@effect/vitest";
import { InstanceDirectory } from "@usine/core/instance";
import { Context, Effect, Fiber, FileSystem, Layer, Option, Result, Schema, Stream } from "effect";
import { SqlClient } from "effect/sql";
import { LoadedInstance } from "../../src/instance/instance.ts";
import { Settings, UsineConfig } from "../../src/factory.ts";
import { testParserLayer } from "../support/streams.ts";
import {
  commit,
  configurationDiff,
  configurationEntities,
  Configuration,
  ConfigurationChange,
  ConfigurationEntity,
  ConfigurationEntityId,
  ConfigurationEntityKey,
  ConfigurationStore,
  revertConfiguration,
  RuleSaver,
} from "../../src/configuration/store.ts";
import {
  ConfigurationFolder,
  formatConfigurationEntity,
  parseConfigurationEntity,
} from "../../src/configuration/folder.ts";
import { memoryConfigurationLayer } from "../../src/configuration/memory.ts";
import {
  configurationLedger,
  configurationUpgradeLedger,
  sqliteConfigurationLayer,
  storedUpgradeChannel,
} from "../../src/configuration/sqlite/store.ts";
import { fixture, initialChanges, metadata, migratedFixture, parser, zero } from "./support.ts";

const decodeObject = Schema.decodeUnknownEffect(Schema.JsonObject);
const initialize = Effect.gen(function* () {
  const store = yield* ConfigurationStore;
  const changes = yield* initialChanges;
  return yield* store.commit({ expected: zero, changes, ...metadata });
});

const adapters = [
  ["memory", memoryConfigurationLayer.pipe(Layer.provide(testParserLayer))],
  [
    "sqlite",
    sqliteConfigurationLayer.pipe(
      Layer.provide(testParserLayer),
      Layer.provide(SqliteClient.layer({ filename: ":memory:" })),
    ),
  ],
] as const;

for (const [name, layer] of adapters)
  describe(`${name} configuration store contract`, () => {
    it.effect("stores defaults and round-trips every entity kind without changes", () =>
      Effect.gen(function* () {
        const fixtureInstance = yield* fixture;
        const store = yield* ConfigurationStore;
        const folder = yield* ConfigurationFolder;
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* fs.makeTempDirectoryScoped();
        const root = InstanceDirectory.make(directory);

        const canonical = configurationEntities(fixtureInstance);
        const initial = yield* initialChanges;
        const changes = yield* Effect.forEach(initial, (change) =>
          Effect.gen(function* () {
            if (change.key.kind !== "loop") return change;
            const after = yield* Effect.transposeOption(Option.map(change.after, decodeObject));
            return ConfigurationChange.make({
              ...change,
              after: Option.map(
                after,
                ({ maxCycles: _cycles, permissions: _permissions, ...fields }) => fields,
              ),
            });
          }),
        );
        const revision = yield* store.commit({ expected: zero, changes, ...metadata });
        expect(revision.changes).toEqual(configurationDiff([], canonical));
        const { instance } = yield* store.read;
        if (Option.isNone(instance)) return yield* Effect.die("configuration is uninitialized");
        const exportedInstance = yield* migratedFixture(instance.value);
        yield* folder.export(root, exportedInstance);
        const reloadedInstance = yield* folder.load(root);
        const imported = configurationEntities(reloadedInstance);
        expect(new Set(imported.map(({ key }) => key.kind))).toEqual(
          new Set(["settings", "worker", "repository", "project", "label", "loop", "agent"]),
        );
        expect(
          imported.filter(({ key }) => key.kind === "label").map(({ key }) => key.identifier),
        ).toEqual(["acme-project/ready", "acme-project/needs/review"]);
        const migratedInstance = yield* migratedFixture(instance.value);
        const valueDecoded1 = configurationEntities(migratedInstance);
        expect(configurationDiff(valueDecoded1, imported)).toEqual([]);
        for (const entity of imported) {
          const formattedEntity = yield* formatConfigurationEntity(entity);
          const edited = yield* parseConfigurationEntity(parser, entity.key, formattedEntity);
          expect(configurationDiff([entity], [edited])).toEqual([]);
        }
      }).pipe(
        Effect.scoped,
        Effect.provide(
          layer.pipe(
            Layer.provideMerge(ConfigurationFolder.layer.pipe(Layer.provide(testParserLayer))),
            Layer.provideMerge(NodeServices.layer),
          ),
        ),
      ),
    );

    it.effect("keeps the authenticated saver only on revisions that change a supervisor rule", () =>
      Effect.gen(function* () {
        const store = yield* ConfigurationStore;
        const saver = {
          member: TurnMember.make({ id: GitHubUserId.make(1), login: OperatorLogin.make("ada") }),
          credential: PostedWithSession.make({}),
        };
        const initial = yield* initialize.pipe(Effect.provideService(RuleSaver, saver));
        expect(initial.saver).toBeUndefined();
        const key = ConfigurationEntityKey.make({
          kind: "rule",
          identifier: ConfigurationEntityId.make("review"),
        });
        const rule = {
          name: key.identifier,
          scope: { _tag: "Instance" },
          trigger: { on: "pr", if: "item.number > 0" },
          instruction: "Review this PR.",
        };
        const imported = yield* store.commit({
          expected: initial.number,
          changes: [
            ConfigurationChange.make({ key, before: Option.none(), after: Option.some(rule) }),
          ],
          ...metadata,
        });
        expect(imported.saver).toBeUndefined();
        const [created] = imported.changes;
        assert(created !== undefined);
        const resumed = yield* store
          .commit({
            expected: imported.number,
            changes: [
              ConfigurationChange.make({
                key,
                before: created.after,
                after: Option.some({ ...rule, paused: false }),
              }),
              ConfigurationChange.make({
                key: ConfigurationEntityKey.make({
                  kind: "worker",
                  identifier: ConfigurationEntityId.make("extra"),
                }),
                before: Option.none(),
                after: Option.some({ name: "extra", kind: "local" }),
              }),
            ],
            ...metadata,
          })
          .pipe(Effect.provideService(RuleSaver, saver));
        const history = yield* store.list(Option.some(key));
        expect(history.map(({ number, saver }) => [number, saver])).toEqual([
          [imported.number, undefined],
          [resumed.number, saver],
        ]);
      }).pipe(Effect.provide(layer)),
    );

    it.effect("records and reverts a multiline supervisor persona in settings history", () =>
      Effect.gen(function* () {
        const store = yield* ConfigurationStore;
        const initial = yield* initialize;
        const original = yield* fixture;
        const settings = configurationEntities(original).find(({ key }) => key.kind === "settings");
        assert(settings !== undefined);
        const value = yield* decodeObject(settings.value);
        const previous = yield* decodeObject(value.settings);
        const instructions = "# Reviews\nAsk the owner before merging.";
        const edited = ConfigurationEntity.make({
          key: settings.key,
          value: { ...value, settings: { ...previous, supervisor_persona: instructions } },
        });
        const revision = yield* store.commit({
          expected: initial.number,
          changes: configurationDiff([settings], [edited]),
          ...metadata,
        });
        const current = yield* store.read;
        const persona = ({ instance }: Configuration) =>
          Option.flatMap(instance, ({ config }) => config.settings.supervisorPersona);
        expect(persona(current)).toEqual(Option.some(instructions));
        const history = yield* store.list(Option.some(settings.key));
        expect(history.map(({ number }) => number)).toEqual([initial.number, revision.number]);
        const saved = history.at(-1);
        assert(saved !== undefined);
        const changes = yield* revertConfiguration(saved, history, current);
        yield* store.commit({ expected: current.number, changes, ...metadata });
        const reverted = yield* store.read;
        expect(persona(reverted)).toEqual(Option.none());
      }).pipe(Effect.provide(layer)),
    );

    it.effect("preserves worker order through imports, value changes, and revision replay", () =>
      Effect.gen(function* () {
        const fixtureInstance = yield* fixture;
        const store = yield* ConfigurationStore;
        yield* initialize;

        const original = configurationEntities(fixtureInstance);
        const workers = original.filter(({ key }) => key.kind === "worker");
        const other = original.filter(({ key }) => key.kind !== "worker");
        const [settings, ...rest] = other;
        if (settings === undefined) return yield* Effect.die("fixture has no settings");
        const reordered = [settings, ...[...workers].reverse(), ...rest];
        const added = ConfigurationEntity.make({
          key: ConfigurationEntityKey.make({
            kind: "worker",
            identifier: ConfigurationEntityId.make("new-preferred"),
          }),
          value: { name: "new-preferred", kind: "local", max_concurrent_attempts: 1 },
        });
        const resized = yield* Effect.forEach(original, (entity) =>
          Effect.gen(function* () {
            if (entity.key.kind !== "worker") return entity;
            const valueDecoded4 = yield* decodeObject(entity.value);
            return ConfigurationEntity.make({
              ...entity,
              value: { ...valueDecoded4, max_concurrent_attempts: 2 },
            });
          }),
        );
        for (const candidate of [
          [settings, ...workers, added, ...rest],
          original,
          reordered,
          resized,
          [settings, added, ...[...workers].reverse(), ...rest],
          original,
        ]) {
          const current = yield* store.read;
          const valueDecoded2 = Option.match(current.instance, {
            onNone: () => [],
            onSome: configurationEntities,
          });
          const changes = configurationDiff(valueDecoded2, candidate);
          expect(changes.length).toBeGreaterThan(0);
          if (current.number <= 2)
            expect(changes.map(({ key }) => key.key)).toEqual([added.key.key]);
          const revision = yield* store.commit({ expected: current.number, changes, ...metadata });
          expect(revision.changes.every(({ key }) => key.kind === "worker")).toBe(true);
          for (const entity of other)
            expect(
              (yield* store.list(Option.some(entity.key))).map(({ number }) => number),
            ).toEqual([1]);
          const saved = yield* store.read;
          const savedEntities = Option.map(saved.instance, configurationEntities);
          expect(savedEntities).toEqual(Option.some(candidate));
          expect(configurationDiff(candidate, candidate)).toEqual([]);
        }
        let replayed = Configuration.empty;
        for (const revision of yield* store.changes(zero).pipe(Stream.take(7), Stream.runCollect)) {
          replayed = (yield* commit(parser, replayed, replayed.number, revision.changes, revision))
            .configuration;
          if (revision.number === 4)
            expect(
              Option.map(replayed.instance, ({ config }) => config.workers.map(({ name }) => name)),
            ).toEqual(Option.some(["fallback", "local"]));
        }
        const storedConfiguration = yield* store.read;
        expect(replayed).toEqual(storedConfiguration);
      }).pipe(Effect.provide(layer)),
    );

    it.effect("inserts and removes workers without changing surviving workers' history", () =>
      Effect.gen(function* () {
        const fixtureInstance = yield* fixture;
        const store = yield* ConfigurationStore;
        const initialRevision = yield* initialize;

        let replayed = (yield* commit(
          parser,
          Configuration.empty,
          zero,
          initialRevision.changes,
          initialRevision,
        )).configuration;

        const original = configurationEntities(fixtureInstance);
        const workers = original.filter(({ key }) => key.kind === "worker");
        const other = original.filter(({ key }) => key.kind !== "worker");
        const added = ConfigurationEntity.make({
          key: ConfigurationEntityKey.make({
            kind: "worker",
            identifier: ConfigurationEntityId.make("inserted"),
          }),
          value: { name: "inserted", kind: "local", max_concurrent_attempts: 1 },
        });
        for (let position = 0; position <= workers.length; position++) {
          const candidate = [
            ...other,
            ...workers.slice(0, position),
            added,
            ...workers.slice(position),
          ];
          for (const target of [candidate, original]) {
            const current = yield* store.read;
            const valueDecoded3 = Option.match(current.instance, {
              onNone: () => [],
              onSome: configurationEntities,
            });
            const changes = configurationDiff(valueDecoded3, target);
            expect(changes).toEqual([
              ConfigurationChange.make(
                target === candidate
                  ? {
                      key: added.key,
                      before: Option.none(),
                      after: Option.some(added.value),
                      position,
                    }
                  : { key: added.key, before: Option.some(added.value), after: Option.none() },
              ),
            ]);
            const revision = yield* store.commit({
              expected: current.number,
              changes,
              ...metadata,
            });
            expect(revision.changes).toEqual(changes);
            replayed = (yield* commit(
              parser,
              replayed,
              replayed.number,
              revision.changes,
              revision,
            )).configuration;
            const storedConfiguration = yield* store.read;
            expect(replayed).toEqual(storedConfiguration);
            expect(
              Option.map(replayed.instance, ({ config }) => config.workers.map(({ name }) => name)),
            ).toEqual(
              Option.some(
                target.filter(({ key }) => key.kind === "worker").map(({ key }) => key.identifier),
              ),
            );
          }
        }
        for (const entity of original)
          expect((yield* store.list(Option.some(entity.key))).map(({ number }) => number)).toEqual([
            1,
          ]);
      }).pipe(Effect.provide(layer)),
    );

    it.effect("rejects invalid ordering without writing a revision", () =>
      Effect.gen(function* () {
        const fixtureInstance = yield* fixture;
        const store = yield* ConfigurationStore;
        yield* initialize;
        const current = yield* store.read;

        const entities = configurationEntities(fixtureInstance);
        const workers = entities.filter(({ key }) => key.kind === "worker");
        for (const changes of [
          workers.map(({ key, value }) =>
            ConfigurationChange.make({
              key,
              before: Option.some(value),
              after: Option.some(value),
              position: 1,
            }),
          ),
          ...workers.map(({ key, value }) => [
            ConfigurationChange.make({
              key,
              before: Option.some(value),
              after: Option.some(value),
              position: workers.length,
            }),
          ]),
          workers.map(({ key, value }) =>
            ConfigurationChange.make({
              key,
              before: Option.some(value),
              after: Option.none(),
              position: 1,
            }),
          ),
          ...entities
            .filter(({ key }) => key.kind !== "worker")
            .map(({ key, value }) => [
              ConfigurationChange.make({
                key,
                before: Option.some(value),
                after: Option.some(value),
                position: 0,
              }),
            ]),
        ]) {
          const failure = yield* store
            .commit({ expected: current.number, changes, ...metadata })
            .pipe(Effect.flip);
          expect(failure._tag).toBe("ConfigurationInvalid");
          const storedConfiguration = yield* store.read;
          expect(storedConfiguration).toEqual(current);
          const entries = yield* store.list(Option.none());
          expect(entries).toHaveLength(1);
        }
      }).pipe(Effect.provide(layer)),
    );

    it.effect("refuses all-exe.dev and mixed workers without writing a revision", () =>
      Effect.gen(function* () {
        const fixtureInstance = yield* fixture;
        const store = yield* ConfigurationStore;
        yield* initialize;
        const current = yield* store.read;

        const workers = configurationEntities(fixtureInstance).filter(
          ({ key }) => key.kind === "worker",
        );
        const toExeDev = workers.map(({ key, value }) =>
          ConfigurationChange.make({
            key,
            before: Option.some(value),
            after: Option.some({ name: key.identifier, kind: "exe.dev" }),
          }),
        );
        for (const changes of [toExeDev, toExeDev.slice(1)]) {
          const failure = yield* store
            .commit({ expected: current.number, changes, ...metadata })
            .pipe(Effect.flip);
          assert(failure._tag === "ConfigurationInvalid", failure._tag);
          expect(failure.problems.map(({ file, message }) => ({ file, message }))).toEqual(
            changes.map(({ key }) => ({
              file: `worker:${key.identifier}`,
              message: `Worker "${key.identifier}" has kind exe.dev, which this version of usine doesn't run. Remove the worker or give it another kind.`,
            })),
          );
          const stored = yield* store.read;
          expect(stored).toEqual(current);
        }
      }).pipe(Effect.provide(layer)),
    );

    it.effect(
      "commits atomically, records before and after, filters history, and replays revisions",
      () =>
        Effect.gen(function* () {
          const store = yield* ConfigurationStore;
          const storedConfiguration = yield* store.read;
          expect(storedConfiguration).toEqual(Configuration.empty);
          const initialRevision = yield* initialize;
          const state = yield* store.read;
          expect(state.number).toBe(1);
          const key = ConfigurationEntityKey.make({
            kind: "agent",
            identifier: ConfigurationEntityId.make("developer"),
          });
          const agent = initialRevision.changes.find(
            ({ key: candidate }) => candidate.key === key.key,
          );
          expect(agent).toBeDefined();
          if (agent === undefined) return;
          const agentValue = yield* Effect.transposeOption(Option.map(agent.after, decodeObject));
          const change = ConfigurationChange.make({
            key,
            before: agent.after,
            after: Option.map(agentValue, (value) => ({
              ...value,
              harness: Harness.make("claude"),
              model: "claude-sonnet-4-6",
            })),
          });
          const second = yield* store.commit({
            expected: state.number,
            changes: [change],
            ...metadata,
          });
          expect(second.number).toBe(2);
          expect(second.changes[0]?.before).toEqual(agent.after);

          expect((yield* store.list(Option.some(key))).map(({ number }) => number)).toEqual([1, 2]);
          const currentRevision = yield* store.revision(second.number);
          expect(currentRevision).toEqual(Option.some(second));
          const streamed = yield* store.changes(zero).pipe(Stream.take(2), Stream.runCollect);
          expect(streamed.map(({ number }) => number)).toEqual([1, 2]);
          const current = yield* store.read;
          expect(Option.map(current.instance, ({ agents }) => agents[0]?.harness)).toEqual(
            Option.some("claude"),
          );
        }).pipe(Effect.provide(layer)),
    );

    it.effect(
      "permits only one concurrent writer and leaves no revision for invalid references or CEL",
      () =>
        Effect.gen(function* () {
          const store = yield* ConfigurationStore;
          const initialRevision = yield* initialize;

          const loop = initialRevision.changes.find(({ key }) => key.kind === "loop");
          if (loop === undefined) return yield* Effect.die("fixture has no loop");
          const loopValue = yield* Effect.transposeOption(Option.map(loop.after, decodeObject));
          const invalid = ConfigurationChange.make({
            ...loop,
            before: loop.after,
            after: Option.map(loopValue, (value) => ({
              ...value,
              agent: "missing",
            })),
          });
          const failure = yield* store
            .commit({ expected: initialRevision.number, changes: [invalid], ...metadata })
            .pipe(Effect.flip);
          expect(failure._tag).toBe("ConfigurationInvalid");
          const invalidCel = ConfigurationChange.make({
            ...loop,
            before: loop.after,
            after: Option.map(loopValue, (value) => ({
              ...value,
              body: "{{ nonexistent.value }}",
            })),
          });
          const decodedValue2 = yield* store
            .commit({ expected: initialRevision.number, changes: [invalidCel], ...metadata })
            .pipe(Effect.flip);
          expect(decodedValue2._tag).toBe("ConfigurationInvalid");

          expect((yield* store.list(Option.none())).length).toBe(1);
          const results = yield* Effect.forEach(
            [1, 2],
            () =>
              store
                .commit({ expected: initialRevision.number, changes: [], ...metadata })
                .pipe(Effect.result),
            { concurrency: 2 },
          );
          expect(results.filter(Result.isSuccess)).toHaveLength(1);
          expect(results.filter(Result.isFailure).map(({ failure }) => failure._tag)).toEqual([
            "StaleRevision",
          ]);

          expect((yield* store.read).number).toBe(2);
        }).pipe(Effect.provide(layer)),
    );
  });

// Catches an exported ledger that differs from the one in the database: `usine up` would then
// migrate the store without a backup, or find a pending migration at every start.
it.effect("exports the ledgers that an opened store has", () =>
  Effect.gen(function* () {
    const sqlite = yield* Layer.build(SqliteClient.layer({ filename: ":memory:" }));
    yield* Layer.build(sqliteConfigurationLayer.pipe(Layer.provide(testParserLayer))).pipe(
      Effect.provideContext(sqlite),
    );
    const sql = Context.get(sqlite, SqlClient.SqlClient);

    const migrations =
      yield* sql`SELECT migration_id || '_' || name AS name FROM usine_configuration_migrations ORDER BY migration_id`;
    const upgrades =
      yield* sql`SELECT migration_id || '_' || name AS name FROM usine_configuration_upgrades ORDER BY migration_id`;

    expect(configurationLedger).toEqual({
      table: "usine_configuration_migrations",
      migrations: migrations.map(({ name }) => name),
    });
    expect(configurationUpgradeLedger).toEqual({
      table: "usine_configuration_upgrades",
      migrations: upgrades.map(({ name }) => name),
    });
  }).pipe(Effect.scoped),
);

it.effect("reads the stored upgrade channel independently of the configuration parser", () =>
  Effect.gen(function* () {
    const store = yield* ConfigurationStore;
    const missing = yield* storedUpgradeChannel.pipe(Effect.flip);
    expect(missing.operation).toBe("read stored upgrade channel");
    const instance = yield* fixture;
    const initial = yield* store.commit({
      expected: zero,
      changes: yield* initialChanges,
      ...metadata,
    });
    const defaultChannel = yield* storedUpgradeChannel;
    expect(defaultChannel).toBe("latest");
    const next = LoadedInstance.make({
      ...instance,
      config: UsineConfig.make({
        ...instance.config,
        settings: Settings.make({ ...instance.config.settings, upgradeChannel: "next" }),
      }),
    });
    yield* store.commit({
      expected: initial.number,
      changes: configurationDiff(configurationEntities(instance), configurationEntities(next)),
      ...metadata,
    });
    const channel = yield* storedUpgradeChannel;
    expect(channel).toBe("next");
  }).pipe(
    Effect.provide(
      sqliteConfigurationLayer.pipe(
        Layer.provide(testParserLayer),
        Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })),
      ),
    ),
  ),
);

it.live("observes another SQLite connection and preserves history after reopening", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ directory: sqliteTempDirectory() });
    const connection = () =>
      sqliteConfigurationLayer.pipe(
        Layer.provide(testParserLayer),
        Layer.provide(SqliteClient.layer({ filename: `${directory}/configuration.sqlite` })),
      );
    const services = yield* Layer.build(connection());
    const first = Context.get(services, ConfigurationStore);

    const imported = yield* first.commit({
      expected: zero,
      changes: yield* initialChanges,
      ...metadata,
    });
    const secondConnectionServices = yield* Layer.build(connection());
    const second = Context.get(secondConnectionServices, ConfigurationStore);
    const watching = yield* first
      .changes(imported.number)
      .pipe(Stream.take(1), Stream.runCollect, Effect.forkChild);
    const revision = yield* second.commit({ expected: imported.number, changes: [], ...metadata });

    expect((yield* Fiber.join(watching)).map(({ number }) => number)).toEqual([revision.number]);
    const reopenedConnectionServices = yield* Layer.build(connection());
    const reopened = Context.get(reopenedConnectionServices, ConfigurationStore);

    expect((yield* reopened.read).number).toBe(2);

    expect((yield* reopened.list(Option.none())).map(({ number }) => number)).toEqual([1, 2]);
  }).pipe(Effect.scoped, Effect.timeout("10 seconds"), Effect.provide(NodeServices.layer)),
);
