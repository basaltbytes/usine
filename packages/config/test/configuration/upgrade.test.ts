import { sqliteTempDirectory } from "../../../../tooling/test/sqlite.mts";
import { NodeServices } from "@effect/platform-node";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { SqlClient } from "effect/sql";
import { assert, expect, it } from "@effect/vitest";
import { MarcbachmannCelLayer } from "@usine/expression/marcbachmann-cel";
import { Context, Effect, FileSystem, Layer, Logger, Option, Schema } from "effect";
import { LoadedInstance } from "../../src/instance/instance.ts";
import {
  ConfigParser,
  RETIRED_CI_ON_GREEN_MESSAGE,
  RETIRED_OUTCOME_LABELS_MESSAGE,
} from "../../src/parser.ts";
import { EffectRegistry } from "../../src/effect.ts";
import { StreamCatalog } from "../../src/stream/catalog.ts";
import type { StreamDescriptor } from "@usine/plugin/stream";
import { testParserLayer, testStreams } from "../support/streams.ts";
import { CI_WITHOUT_GREEN_LABELS_MESSAGE } from "../../src/configuration/upgrade.ts";
import { LoopFile, QuarantinedStoredLoop } from "../../src/loop.ts";
import { CycleLimit } from "@usine/core/cycle-budget";
import { InstancePath } from "../../src/file.ts";
import { writeYaml } from "../../src/yaml/writer.ts";
import {
  commit,
  configurationDiff,
  configurationEntities,
  Configuration,
  ConfigurationChange,
  ConfigurationEntity,
  ConfigurationEntityId,
  ConfigurationEntityKey,
  ConfigurationRevision,
  ConfigurationRevisionNumber,
  ConfigurationStore,
  quarantinedStoredLoops,
  revertConfiguration,
} from "../../src/configuration/store.ts";
import {
  formatConfigurationEntity,
  formatQuarantinedLoop,
  formatRevisionEntity,
} from "../../src/configuration/folder.ts";
import { replay } from "../../src/configuration/commit.ts";
import { LoopJson } from "../../src/configuration/entities.ts";
import { sqliteConfigurationLayer } from "../../src/configuration/sqlite/store.ts";
import { initialChanges, metadata, parser, zero } from "./support.ts";

it.live("quarantines a stored loop that declares outcome labels and runs the others", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ directory: sqliteTempDirectory() });
    const sqlite = SqliteClient.layer({ filename: `${directory}/configuration.sqlite` });
    const open = Effect.map(
      Layer.build(
        sqliteConfigurationLayer.pipe(Layer.provide(testParserLayer), Layer.provide(sqlite)),
      ),
      (services) => Context.get(services, ConfigurationStore),
    );
    const first = yield* open;
    const nightly = yield* parser.parseLoopFile(
      InstancePath.make("loops/nightly.md"),
      "---\ntrigger: { on: schedule, cron: '0 3 * * *', if: 'true' }\nagent: developer\n---\nCheck the build.\n",
    );
    const nightlyKey = ConfigurationEntityKey.make({
      kind: "loop",
      identifier: ConfigurationEntityId.make("nightly"),
    });
    const imported = yield* initialChanges;
    const nightlyValue = yield* Schema.encodeEffect(LoopJson)(nightly);
    yield* first.commit({
      expected: zero,
      changes: [
        ...imported,
        ConfigurationChange.make({
          key: nightlyKey,
          before: Option.none(),
          after: Option.some(nightlyValue),
        }),
      ],
      ...metadata,
    });

    // An earlier version stored `implement` with outcome labels.
    const sqlServices = yield* Layer.build(sqlite);
    const sql = Context.get(sqlServices, SqlClient.SqlClient);
    const StoredRow = Schema.fromJsonString(
      Schema.Struct({ key: Schema.Json, value: Schema.JsonObject }),
    );
    const [row] = yield* sql<{
      readonly value: string;
    }>`SELECT value FROM usine_configuration_entities WHERE key = 'loop:implement'`;
    if (row === undefined) return yield* Effect.die("missing loop:implement");
    const entity = yield* Schema.decodeEffect(StoredRow)(row.value);
    const legacy = yield* Schema.encodeEffect(StoredRow)({
      ...entity,
      value: { ...entity.value, outcomeLabels: ["review"] },
    });
    yield* sql`UPDATE usine_configuration_entities SET value = ${legacy} WHERE key = 'loop:implement'`;

    const reopened = yield* open;
    const loaded = yield* reopened.read;
    expect(loaded.number).toBe(1);
    assert(Option.isSome(loaded.instance));
    expect(loaded.instance.value.loops.map(({ name }) => name)).toEqual(["nightly"]);
    expect(
      loaded.instance.value.quarantinedLoops.map(({ file, error }) => [file, error.message]),
    ).toEqual([["loops/implement.md", RETIRED_OUTCOME_LABELS_MESSAGE]]);
    const storedValue = { ...entity.value, outcomeLabels: ["review"] };
    const implementKey = ConfigurationEntityKey.make({
      kind: "loop",
      identifier: ConfigurationEntityId.make("implement"),
    });
    const storedEntity = ConfigurationEntity.make({ key: implementKey, value: storedValue });
    expect(quarantinedStoredLoops(loaded.instance.value).map(({ entity }) => entity)).toEqual([
      storedEntity,
    ]);
    const text = yield* formatQuarantinedLoop(storedEntity);
    expect(text).toContain("outcome_labels:\n  - review\n");
    expect(text).toContain("\n---\n");

    // Another change keeps the stored loop, which stays quarantined.
    const limited = yield* Schema.encodeEffect(LoopJson)(
      LoopFile.make({ ...nightly, maxCycles: CycleLimit.make(2) }),
    );
    const limitNightly = ConfigurationChange.make({
      key: nightlyKey,
      before: Option.some(nightlyValue),
      after: Option.some(limited),
    });
    // The configuration that a commit or a replay installs keeps the quarantine.
    const installed = yield* commit(parser, loaded, loaded.number, [limitNightly], metadata);
    assert(Option.isSome(installed.configuration.instance));
    expect(installed.configuration.instance.value.quarantinedLoops).toEqual(
      loaded.instance.value.quarantinedLoops,
    );
    const edited = yield* reopened.commit({
      expected: loaded.number,
      changes: [limitNightly],
      ...metadata,
    });
    expect(edited.number).toBe(2);
    expect(edited.changes.map(({ key }) => key.key)).toEqual(["loop:nightly"]);
    const [kept] = yield* sql<{
      readonly value: string;
    }>`SELECT value FROM usine_configuration_entities WHERE key = 'loop:implement'`;
    expect(kept?.value).toBe(legacy);
    const after = yield* reopened.read;
    assert(Option.isSome(after.instance));
    expect(after.instance.value.quarantinedLoops.map(({ file }) => file)).toEqual([
      "loops/implement.md",
    ]);

    // A change that expects no stored loop is refused: the quarantined loop is stored.
    const added = yield* reopened
      .commit({
        expected: after.number,
        changes: [
          ConfigurationChange.make({
            key: implementKey,
            before: Option.none(),
            after: Option.some(entity.value),
          }),
        ],
        ...metadata,
      })
      .pipe(Effect.flip);
    expect(added._tag).toBe("ConfigurationInvalid");

    // Writing the loop again in the current format changes the stored loop and runs it.
    const rewrite = ConfigurationChange.make({
      key: implementKey,
      before: Option.some(storedValue),
      after: Option.some(entity.value),
    });
    const replaced = yield* commit(parser, after, after.number, [rewrite], metadata);
    assert(Option.isSome(replaced.configuration.instance));
    expect(replaced.configuration.instance.value.quarantinedLoops).toEqual([]);
    expect(replaced.configuration.instance.value.loops.map(({ name }) => name).sort()).toEqual([
      "implement",
      "nightly",
    ]);
    const rewritten = yield* reopened.commit({
      expected: after.number,
      changes: [rewrite],
      ...metadata,
    });
    expect(rewritten.number).toBe(3);
    expect(rewritten.changes).toEqual([
      ConfigurationChange.make({
        key: implementKey,
        before: Option.some(storedValue),
        after: Option.some(entity.value),
      }),
    ]);
    const fixed = yield* reopened.read;
    assert(Option.isSome(fixed.instance));
    expect(fixed.instance.value.loops.map(({ name }) => name).sort()).toEqual([
      "implement",
      "nightly",
    ]);
    expect(fixed.instance.value.quarantinedLoops).toEqual([]);
  }).pipe(Effect.scoped, Effect.timeout("10 seconds"), Effect.provide(NodeServices.layer)),
);

it.live(
  "reads a stored loop's old stream name and quarantines a loop on an unregistered stream",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ directory: sqliteTempDirectory() });
      const sqlite = SqliteClient.layer({ filename: `${directory}/configuration.sqlite` });
      const open = (streams: ReadonlyArray<StreamDescriptor>) =>
        Effect.map(
          Layer.build(
            sqliteConfigurationLayer.pipe(
              Layer.provide(
                ConfigParser.layer.pipe(
                  Layer.provide(
                    Layer.mergeAll(
                      MarcbachmannCelLayer,
                      StreamCatalog.make(streams),
                      Layer.succeed(EffectRegistry, { specs: [] }),
                    ),
                  ),
                ),
              ),
              Layer.provide(sqlite),
            ),
          ),
          (services) => Context.get(services, ConfigurationStore),
        );
      const first = yield* open(testStreams);
      yield* first.commit({ expected: zero, changes: yield* initialChanges, ...metadata });

      // An earlier version stored `implement` with the old name of its stream.
      const sqlServices = yield* Layer.build(sqlite);
      const sql = Context.get(sqlServices, SqlClient.SqlClient);
      const StoredRow = Schema.fromJsonString(
        Schema.Struct({ key: Schema.Json, value: Schema.JsonObject }),
      );
      const [row] = yield* sql<{
        readonly value: string;
      }>`SELECT value FROM usine_configuration_entities WHERE key = 'loop:implement'`;
      if (row === undefined) return yield* Effect.die("missing loop:implement");
      const entity = yield* Schema.decodeEffect(StoredRow)(row.value);
      expect(entity.value.trigger).toMatchObject({ on: "github.issue" });
      const legacy = yield* Schema.encodeEffect(StoredRow)({
        ...entity,
        value: { ...entity.value, trigger: { ...Object(entity.value.trigger), on: "issue" } },
      });
      yield* sql`UPDATE usine_configuration_entities SET value = ${legacy} WHERE key = 'loop:implement'`;

      const aliased = yield* (yield* open(testStreams)).read;
      assert(Option.isSome(aliased.instance));
      expect(aliased.instance.value.loops.map(({ name, trigger }) => [name, trigger.on])).toEqual([
        ["implement", "github.issue"],
      ]);
      const encoded = yield* Schema.encodeEffect(LoopJson)(aliased.instance.value.loops[0]!);
      expect(encoded).toMatchObject({ trigger: { on: "github.issue" } });

      const withoutGitHub = yield* (yield* open(
        testStreams.filter(({ name }) => name === "schedule"),
      )).read;
      assert(Option.isSome(withoutGitHub.instance));
      expect(withoutGitHub.instance.value.loops).toEqual([]);
      const [quarantined] = withoutGitHub.instance.value.quarantinedLoops;
      assert(quarantined?._tag === "QuarantinedStoredLoop");
      expect(quarantined.file).toBe("loops/implement.md");
      expect(quarantined.error.details?.map(({ path }) => path)).toEqual([["trigger", "on"]]);
      expect(quarantined.error.message).toContain("Expected a registered stream: schedule");
    }).pipe(Effect.scoped, Effect.timeout("10 seconds"), Effect.provide(NodeServices.layer)),
);

it.live.each([
  {
    stored: "ci.onGreen",
    ci: { fixLoop: "nightly", timeoutSeconds: 60, onGreen: [] },
    message: RETIRED_CI_ON_GREEN_MESSAGE,
  },
  {
    stored: "a CI policy without labels.onGreen",
    ci: { fixLoop: "nightly", timeoutSeconds: 60 },
    message: CI_WITHOUT_GREEN_LABELS_MESSAGE,
  },
])(
  "quarantines a stored loop with $stored and runs the others, with a scheduled CI loop",
  ({ ci, message }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ directory: sqliteTempDirectory() });
      const sqlite = SqliteClient.layer({ filename: `${directory}/configuration.sqlite` });
      const open = Effect.map(
        Layer.build(
          sqliteConfigurationLayer.pipe(Layer.provide(testParserLayer), Layer.provide(sqlite)),
        ),
        (services) => Context.get(services, ConfigurationStore),
      );
      const first = yield* open;
      const imported = yield* initialChanges;
      // A schedule loop with a CI policy can't declare labels, so it needs no labels.onGreen.
      const nightly = yield* parser.parseLoopFile(
        InstancePath.make("loops/nightly.md"),
        "---\ntrigger: { on: schedule, cron: '0 3 * * *', if: 'true' }\nagent: developer\nci:\n  fix_loop: nightly\n  timeout_seconds: 60\n---\nCheck the build.\n",
      );
      const nightlyValue = yield* Schema.encodeEffect(LoopJson)(nightly);
      yield* first.commit({
        expected: zero,
        changes: [
          ...imported,
          ConfigurationChange.make({
            key: ConfigurationEntityKey.make({
              kind: "loop",
              identifier: ConfigurationEntityId.make("nightly"),
            }),
            before: Option.none(),
            after: Option.some(nightlyValue),
          }),
        ],
        ...metadata,
      });

      // An earlier version stored `implement` with a CI policy in its own format.
      const sqlServices = yield* Layer.build(sqlite);
      const sql = Context.get(sqlServices, SqlClient.SqlClient);
      const StoredRow = Schema.fromJsonString(
        Schema.Struct({ key: Schema.Json, value: Schema.JsonObject }),
      );
      const [row] = yield* sql<{
        readonly value: string;
      }>`SELECT value FROM usine_configuration_entities WHERE key = 'loop:implement'`;
      if (row === undefined) return yield* Effect.die("missing loop:implement");
      const entity = yield* Schema.decodeEffect(StoredRow)(row.value);
      const legacy = yield* Schema.encodeEffect(StoredRow)({
        ...entity,
        value: { ...entity.value, ci: { _tag: "Some", value: ci } },
      });
      yield* sql`UPDATE usine_configuration_entities SET value = ${legacy} WHERE key = 'loop:implement'`;

      const reopened = yield* open;
      const loaded = yield* reopened.read;
      assert(Option.isSome(loaded.instance));
      expect(loaded.instance.value.loops.map(({ name }) => name)).not.toContain("implement");
      expect(loaded.instance.value.loops.map(({ name }) => name)).toContain("nightly");
      expect(
        loaded.instance.value.quarantinedLoops.map(({ file, error }) => [file, error.message]),
      ).toEqual([["loops/implement.md", message]]);

      const implementKey = ConfigurationEntityKey.make({
        kind: "loop",
        identifier: ConfigurationEntityId.make("implement"),
      });
      const storedValue = { ...entity.value, ci: { _tag: "Some", value: ci } };
      const text = yield* formatQuarantinedLoop(
        ConfigurationEntity.make({ key: implementKey, value: storedValue }),
      );
      expect(text).toContain("ci:\n  fix_loop: nightly\n  timeout_seconds: 60\n");
      expect(text.includes("  on_green: []\n")).toBe(Object.hasOwn(ci, "onGreen"));

      // A stored value can keep keys that usine ignores, when the configuration was invalid
      // without them. A change states the value as stored.
      const unupgradedValue = { ...storedValue, outcomeLabels: [] };
      const unupgraded = Configuration.make({
        number: loaded.number,
        instance: Option.some(
          LoadedInstance.make({
            ...loaded.instance.value,
            quarantinedLoops: quarantinedStoredLoops(loaded.instance.value).map(({ file, error }) =>
              QuarantinedStoredLoop.make({
                file,
                error,
                entity: ConfigurationEntity.make({ key: implementKey, value: unupgradedValue }),
              }),
            ),
          }),
        ),
      });
      const accepted = yield* commit(
        parser,
        unupgraded,
        loaded.number,
        [
          ConfigurationChange.make({
            key: implementKey,
            before: Option.some(unupgradedValue),
            after: Option.some(entity.value),
          }),
        ],
        metadata,
      );
      expect(accepted.revision.changes.map(({ key }) => key.key)).toEqual(["loop:implement"]);

      // Writing the loop again changes the stored loop.
      const rewritten = yield* reopened.commit({
        expected: loaded.number,
        changes: [
          ConfigurationChange.make({
            key: implementKey,
            before: Option.some(storedValue),
            after: Option.some(entity.value),
          }),
        ],
        ...metadata,
      });
      expect(rewritten.changes.map(({ key, before }) => [key.key, before])).toEqual([
        ["loop:implement", Option.some(storedValue)],
      ]);
      const fixed = yield* reopened.read;
      assert(Option.isSome(fixed.instance));
      expect(fixed.instance.value.loops.map(({ name }) => name)).toContain("implement");
      expect(fixed.instance.value.quarantinedLoops).toEqual([]);
    }).pipe(Effect.scoped, Effect.timeout("10 seconds"), Effect.provide(NodeServices.layer)),
);

it.live("runs every stored loop that an earlier version wrote with empty outcome labels", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ directory: sqliteTempDirectory() });
    const sqlite = SqliteClient.layer({ filename: `${directory}/configuration.sqlite` });
    const open = Effect.map(
      Layer.build(
        sqliteConfigurationLayer.pipe(Layer.provide(testParserLayer), Layer.provide(sqlite)),
      ),
      (services) => Context.get(services, ConfigurationStore),
    );
    const first = yield* open;
    const nightly = yield* parser.parseLoopFile(
      InstancePath.make("loops/nightly.md"),
      "---\ntrigger: { on: schedule, cron: '0 3 * * *', if: 'true' }\nagent: developer\n---\nCheck the build.\n",
    );
    const imported = yield* initialChanges;
    const nightlyValue = yield* Schema.encodeEffect(LoopJson)(nightly);
    yield* first.commit({
      expected: zero,
      changes: [
        ...imported,
        ConfigurationChange.make({
          key: ConfigurationEntityKey.make({
            kind: "loop",
            identifier: ConfigurationEntityId.make("nightly"),
          }),
          before: Option.none(),
          after: Option.some(nightlyValue),
        }),
      ],
      ...metadata,
    });

    // The earlier encoder wrote `outcomeLabels: []` for every loop without outcome labels.
    const sqlServices = yield* Layer.build(sqlite);
    const sql = Context.get(sqlServices, SqlClient.SqlClient);
    const StoredRow = Schema.fromJsonString(
      Schema.Struct({ key: Schema.Json, value: Schema.JsonObject }),
    );
    const rows = yield* sql<{
      readonly key: string;
      readonly value: string;
    }>`SELECT key, value FROM usine_configuration_entities WHERE key LIKE 'loop:%'`;
    expect(rows.map(({ key }) => key).sort()).toEqual(["loop:implement", "loop:nightly"]);
    for (const row of rows) {
      const entity = yield* Schema.decodeEffect(StoredRow)(row.value);
      const legacy = yield* Schema.encodeEffect(StoredRow)({
        ...entity,
        value: { ...entity.value, outcomeLabels: [] },
      });
      yield* sql`UPDATE usine_configuration_entities SET value = ${legacy} WHERE key = ${row.key}`;
    }

    const reopened = yield* open;
    const loaded = yield* reopened.read;
    expect(loaded.number).toBe(2);
    assert(Option.isSome(loaded.instance));
    expect(loaded.instance.value.loops.map(({ name }) => name).sort()).toEqual([
      "implement",
      "nightly",
    ]);
    expect(loaded.instance.value.quarantinedLoops).toEqual([]);
    const upgrade = yield* reopened.revision(ConfigurationRevisionNumber.make(2));
    assert(Option.isSome(upgrade));
    expect(upgrade.value.message).toEqual(
      Option.some("Removed empty outcome_labels, which usine ignores"),
    );
    expect(upgrade.value.changes.map(({ key }) => key.key).sort()).toEqual([
      "loop:implement",
      "loop:nightly",
    ]);
    const stored = yield* sql<{
      readonly value: string;
    }>`SELECT value FROM usine_configuration_entities`;
    expect(stored.filter(({ value }) => value.includes("outcomeLabels"))).toEqual([]);
  }).pipe(Effect.scoped, Effect.timeout("10 seconds"), Effect.provide(NodeServices.layer)),
);

it.effect("shows a stored loop with outcome labels as its stored JSON in History", () =>
  Effect.gen(function* () {
    const nightly = yield* parser.parseLoopFile(
      InstancePath.make("loops/nightly.md"),
      "---\ntrigger: { on: schedule, cron: '0 3 * * *', if: 'true' }\nagent: developer\n---\nCheck the build.\n",
    );
    const value = yield* Schema.encodeEffect(LoopJson)(nightly);
    const fields = yield* Schema.decodeUnknownEffect(Schema.JsonObject)(value);
    const key = ConfigurationEntityKey.make({
      kind: "loop",
      identifier: ConfigurationEntityId.make("nightly"),
    });
    const legacy = ConfigurationEntity.make({
      key,
      value: { ...fields, outcomeLabels: ["passed"] },
    });

    const refused = yield* formatConfigurationEntity(legacy).pipe(Effect.flip);
    expect(refused._tag).toBe("ConfigurationInvalid");
    const shown = yield* formatRevisionEntity(legacy);
    expect(shown).toBe(writeYaml(legacy.value));
    expect(shown).toContain("outcomeLabels:\n  - passed\n");

    const current = ConfigurationEntity.make({ key, value });
    const currentShown = yield* formatRevisionEntity(current);
    const currentFormatted = yield* formatConfigurationEntity(current);
    expect(currentShown).toBe(currentFormatted);

    const earlier = ConfigurationEntity.make({ key, value: { ...fields, outcomeLabels: [] } });
    const earlierShown = yield* formatRevisionEntity(earlier);
    expect(earlierShown).toBe(currentFormatted);
    expect(earlierShown).not.toContain("outcome_labels");
  }),
);

it.effect("shows a quarantined loop whose fields don't decode as its stored JSON", () =>
  Effect.gen(function* () {
    const nightly = yield* parser.parseLoopFile(
      InstancePath.make("loops/nightly.md"),
      "---\ntrigger: { on: schedule, cron: '0 3 * * *', if: 'true' }\nagent: developer\n---\nCheck the build.\n",
    );
    const value = yield* Schema.encodeEffect(LoopJson)(nightly);
    const fields = yield* Schema.decodeUnknownEffect(Schema.JsonObject)(value);
    const key = ConfigurationEntityKey.make({
      kind: "loop",
      identifier: ConfigurationEntityId.make("nightly"),
    });
    const quarantined = ConfigurationEntity.make({
      key,
      value: { ...fields, outcomeLabels: ["passed"] },
    });
    const formatted = yield* formatQuarantinedLoop(quarantined);
    expect(formatted).toContain("outcome_labels:\n  - passed\n");
    expect(formatted.startsWith("---\n")).toBe(true);

    const undecodable = ConfigurationEntity.make({
      key,
      value: { ...fields, outcomeLabels: ["passed"], maxCycles: "many" },
    });
    const shown = yield* formatQuarantinedLoop(undecodable);
    expect(shown).toBe(writeYaml(undecodable.value));
    expect(shown).toContain("maxCycles: many\n");
  }),
);

const EntityRow = ConfigurationEntity.pipe(Schema.toCodecJson, Schema.fromJsonString);
const RevisionRow = ConfigurationRevision.pipe(Schema.toCodecJson, Schema.fromJsonString);

/** Adds the coordinator and parent keys that earlier versions stored to an agent or settings value. */
const withRemovedKeys = (key: ConfigurationEntityKey, value: Schema.Json): Schema.Json => {
  const fields = Schema.decodeUnknownOption(Schema.JsonObject)(value);
  if (Option.isNone(fields)) return value;
  if (key.kind === "agent")
    return {
      ...fields.value,
      parentModel: { _tag: "Some", value: "openai-codex/gpt-5.6-terra" },
      parentEffort: { _tag: "None" },
      coordinator: "session",
    };
  const settings = Schema.decodeUnknownOption(Schema.JsonObject)(fields.value.settings);
  if (key.kind !== "settings" || Option.isNone(settings)) return value;
  return {
    ...fields.value,
    settings: {
      ...settings.value,
      coordinator: "events",
      parent_model: "openai-codex/gpt-5.6-terra",
      parent_effort: "low",
    },
  };
};

it.live("loads stored agents and settings that keep the removed coordinator and parent keys", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ directory: sqliteTempDirectory() });
    const sqlite = SqliteClient.layer({ filename: `${directory}/configuration.sqlite` });
    const open = Effect.map(
      Layer.build(
        sqliteConfigurationLayer.pipe(Layer.provide(testParserLayer), Layer.provide(sqlite)),
      ),
      (services) => Context.get(services, ConfigurationStore),
    );
    const store = yield* open;
    const changes = yield* initialChanges;
    yield* store.commit({ expected: zero, changes, ...metadata });

    // Rewrites the stored values and revision 1 as an earlier version wrote them.
    const sqlServices = yield* Layer.build(sqlite);
    const sql = Context.get(sqlServices, SqlClient.SqlClient);
    const rows = yield* sql<{
      readonly key: string;
      readonly value: string;
    }>`SELECT key, value FROM usine_configuration_entities`;
    for (const row of rows) {
      const entity = yield* Schema.decodeEffect(EntityRow)(row.value);
      const value = yield* Schema.encodeEffect(EntityRow)(
        ConfigurationEntity.make({
          key: entity.key,
          value: withRemovedKeys(entity.key, entity.value),
        }),
      );
      yield* sql`UPDATE usine_configuration_entities SET value = ${value} WHERE key = ${row.key}`;
    }
    const [first] = yield* sql<{
      readonly value: string;
    }>`SELECT value FROM usine_configuration_revisions WHERE number = 1`;
    if (first === undefined) return yield* Effect.die("missing revision 1");
    const imported = yield* Schema.decodeEffect(RevisionRow)(first.value);
    const legacy = yield* Schema.encodeEffect(RevisionRow)(
      ConfigurationRevision.make({
        ...imported,
        changes: imported.changes.map((change) =>
          ConfigurationChange.make({
            ...change,
            after: Option.map(change.after, (value) => withRemovedKeys(change.key, value)),
          }),
        ),
      }),
    );
    yield* sql`UPDATE usine_configuration_revisions SET value = ${legacy} WHERE number = 1`;

    const reopened = yield* open;
    const loaded = yield* reopened.read;
    expect(loaded.number).toBe(2);
    assert(Option.isSome(loaded.instance));
    expect(loaded.instance.value.agents.map(({ name }) => name)).toEqual(["developer"]);
    expect(loaded.instance.value.loops.map(({ name }) => name)).toEqual(["implement"]);
    const upgrade = yield* reopened.revision(ConfigurationRevisionNumber.make(2));
    assert(Option.isSome(upgrade));
    expect(upgrade.value.message).toEqual(
      Option.some("Removed coordinator, parent_model, and parent_effort, which usine ignores"),
    );
    expect(upgrade.value.changes.map(({ key }) => key.key).sort()).toEqual([
      "agent:developer",
      "settings:instance",
    ]);
    const stored = yield* sql<{
      readonly value: string;
    }>`SELECT value FROM usine_configuration_entities`;
    expect(stored.filter(({ value }) => /coordinator|parent/u.test(value))).toEqual([]);

    // Revert and the revision stream replay the history that still holds the keys.
    let replayed = Configuration.empty;
    for (const revision of yield* reopened.list(Option.none()))
      replayed = (yield* replay(parser, replayed, replayed.number, revision.changes, revision))
        .configuration;
    expect(replayed.number).toBe(2);
  }).pipe(Effect.scoped, Effect.timeout("10 seconds"), Effect.provide(NodeServices.layer)),
);

const extraRepository = ConfigurationChange.make({
  key: ConfigurationEntityKey.make({
    kind: "repository",
    identifier: ConfigurationEntityId.make("acme/extra"),
  }),
  before: Option.none(),
  after: Option.some({ name: "acme/extra" }),
});
/**
 * Changes worker `fallback` in `configuration` from its stored value to kind `kind`, or removes it
 * when `kind` is none.
 */
const fallbackChange = (configuration: Configuration, kind: Option.Option<string>) =>
  Effect.gen(function* () {
    assert(Option.isSome(configuration.instance));
    const stored = configurationEntities(configuration.instance.value).find(
      ({ key }) => key.key === "worker:fallback",
    );
    if (stored === undefined) return yield* Effect.die("missing worker:fallback");
    return ConfigurationChange.make({
      key: stored.key,
      before: Option.some(stored.value),
      after: Option.map(kind, (value) => ({ name: "fallback", kind: value })),
    });
  });
const exeDevRefusal = {
  file: "worker:fallback",
  message: `Worker "fallback" has kind exe.dev, which this version of usine doesn't run. Remove the worker or give it another kind.`,
};

/**
 * Opens a SQLite store in a scoped temporary directory and commits the fixture. It then writes
 * revision 2, which sets worker `fallback` to kind exe.dev, as releases before the store refused
 * exe.dev workers saved it.
 */
const exeDevWorkerStore = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* fs.makeTempDirectoryScoped({ directory: sqliteTempDirectory() });
  const sqlite = SqliteClient.layer({ filename: `${directory}/configuration.sqlite` });
  const services = yield* Layer.build(
    sqliteConfigurationLayer.pipe(Layer.provide(testParserLayer), Layer.provideMerge(sqlite)),
  );
  const store = Context.get(services, ConfigurationStore);
  const sql = Context.get(services, SqlClient.SqlClient);
  yield* store.commit({ expected: zero, changes: yield* initialChanges, ...metadata });
  const current = yield* store.read;
  const toExeDev = yield* fallbackChange(current, Option.some("exe.dev"));
  const { configuration, revision } = yield* replay(
    parser,
    current,
    current.number,
    [toExeDev],
    metadata,
  );
  assert(Option.isSome(configuration.instance));
  const exeDev = configurationEntities(configuration.instance.value).find(
    ({ key }) => key.key === "worker:fallback",
  );
  if (exeDev === undefined) return yield* Effect.die("missing worker:fallback");
  const value = yield* Schema.encodeEffect(
    ConfigurationRevision.pipe(Schema.toCodecJson, Schema.fromJsonString),
  )(revision);
  yield* sql`INSERT INTO usine_configuration_revisions (number, value) VALUES (${revision.number}, ${value})`;
  const entity = yield* Schema.encodeEffect(
    ConfigurationEntity.pipe(Schema.toCodecJson, Schema.fromJsonString),
  )(exeDev);
  yield* sql`UPDATE usine_configuration_entities SET value = ${entity} WHERE key = 'worker:fallback'`;
  const revisions = Effect.map(
    sql<{
      readonly number: number;
    }>`SELECT number FROM usine_configuration_revisions ORDER BY number`,
    (rows) => rows.map(({ number }) => number),
  );
  return { store, revisions };
});

it.live("reads a stored exe.dev worker and refuses other saves until it is removed", () =>
  Effect.gen(function* () {
    const { store, revisions } = yield* exeDevWorkerStore;
    const stored = yield* store.read;
    expect(stored.number).toBe(2);
    assert(Option.isSome(stored.instance));
    expect(stored.instance.value.config.workers.map(({ name, kind }) => `${name}:${kind}`)).toEqual(
      ["local:local", "fallback:exe.dev"],
    );

    const refused = yield* store
      .commit({
        expected: stored.number,
        changes: [extraRepository],
        ...metadata,
      })
      .pipe(Effect.flip);
    assert(refused._tag === "ConfigurationInvalid", refused._tag);
    expect(refused.problems.map(({ file, message }) => ({ file, message }))).toEqual([
      exeDevRefusal,
    ]);
    const kept = yield* revisions;
    expect(kept).toEqual([1, 2]);

    for (const kind of [Option.none(), Option.some("local")]) {
      const fresh = yield* exeDevWorkerStore;
      const change = yield* fallbackChange(stored, kind);
      const committed = yield* fresh.store.commit({
        expected: stored.number,
        changes: [change],
        ...metadata,
      });
      expect(committed.number).toBe(3);
      const saved = yield* fresh.store.read;
      assert(Option.isSome(saved.instance));
      expect(
        saved.instance.value.config.workers.map(({ name, kind }) => `${name}:${kind}`),
      ).toEqual(Option.isSome(kind) ? ["local:local", "fallback:local"] : ["local:local"]);
    }
  }).pipe(Effect.scoped, Effect.timeout("10 seconds"), Effect.provide(NodeServices.layer)),
);

it.live("reverts a revision over a history that holds an exe.dev worker", () =>
  Effect.gen(function* () {
    const { store, revisions } = yield* exeDevWorkerStore;
    const revertOf = (number: number) =>
      Effect.gen(function* () {
        const current = yield* store.read;
        const target = yield* store.revision(ConfigurationRevisionNumber.make(number));
        assert(Option.isSome(target));
        const history = yield* store.list(Option.none());
        const changes = yield* revertConfiguration(parser, target.value, history, current);
        return yield* store.commit({ expected: current.number, changes, ...metadata });
      });
    const seeded = yield* store.read;
    const toLocal = yield* fallbackChange(seeded, Option.some("local"));
    yield* store.commit({ expected: seeded.number, changes: [toLocal], ...metadata });
    yield* store.commit({
      expected: ConfigurationRevisionNumber.make(3),
      changes: [extraRepository],
      ...metadata,
    });

    // Reverting revision 4 replays revision 2, which holds the exe.dev worker.
    const reverted = yield* revertOf(4);
    expect(reverted.number).toBe(5);
    const current = yield* store.read;
    assert(Option.isSome(current.instance));
    expect(current.instance.value.config.repos.map(({ name }) => name)).not.toContain("acme/extra");

    // Reverting revision 3 would bring the exe.dev worker back.
    const refused = yield* revertOf(3).pipe(Effect.flip);
    assert(refused._tag === "ConfigurationInvalid", refused._tag);
    expect(refused.problems.map(({ file, message }) => ({ file, message }))).toEqual([
      exeDevRefusal,
    ]);
    const written = yield* revisions;
    expect(written).toEqual([1, 2, 3, 4, 5]);
  }).pipe(Effect.scoped, Effect.timeout("10 seconds"), Effect.provide(NodeServices.layer)),
);

it.live(
  "warns on each read of a stored agent whose model names an unlisted provider or no model",
  () =>
    Effect.gen(function* () {
      const sqlite = SqliteClient.layer({ filename: ":memory:" });
      const services = yield* Layer.build(
        sqliteConfigurationLayer.pipe(Layer.provide(testParserLayer), Layer.provideMerge(sqlite)),
      );
      const store = Context.get(services, ConfigurationStore);
      const sql = Context.get(services, SqlClient.SqlClient);
      const setup = yield* parser.parseUsineYaml(
        InstancePath.make("usine.yaml"),
        `version: 1
repos: []
workers:
  - name: pool
    kind: ssh
    root: /srv/usine
    provisioner:
      provider: boxd
      token_env: BOXD_API_KEY
      snapshot: usine-attempt
`,
      );
      const agent = yield* parser.parseAgentFile(
        InstancePath.make("agents/developer.md"),
        "---\nharness: opencode\nmodel: gpt-test\neffort: high\n---\nImplement the issue.\n",
      );
      const instance = LoadedInstance.make({
        config: setup,
        agents: [agent],
        loops: [],
        warnings: [],
        invalidAgents: [],
        quarantinedLoops: [],
      });
      const changes = configurationDiff([], configurationEntities(instance));
      yield* store.commit({ expected: zero, changes, ...metadata });
      const warnings: Array<unknown> = [];
      const logger = Logger.make<unknown, void>(({ logLevel, message }) => {
        if (logLevel === "Warn") warnings.push(message);
      });
      const read = store.read.pipe(Effect.withLogger(logger));
      yield* read;
      expect(warnings).toEqual([]);

      // Earlier versions saved the agent with either model.
      const rejected = [
        {
          model: "anthropic/claude-x",
          reason:
            'OpenCode has no provider "anthropic" for the model "anthropic/claude-x". Choose one of openai, opencode-go, google as <provider>/<model>; a model ID without a provider is openai\'s.',
        },
        { model: "openai/", reason: 'The model "openai/" names no model after its provider' },
      ];
      let stored = "gpt-test";
      for (const { model, reason } of rejected) {
        yield* sql`UPDATE usine_configuration_entities SET value = replace(value, ${stored}, ${model}) WHERE key = 'agent:developer'`;
        stored = model;
        warnings.length = 0;
        const { instance: loaded } = yield* read;
        assert(Option.isSome(loaded));
        expect(loaded.value.agents.map((agent) => agent.model)).toEqual([model]);
        expect(warnings).toEqual([
          [
            "Loaded a stored agent whose model the harness rejects; usine refuses every save until you change its model or harness, or remove it",
            {
              revision: 1,
              agent: "developer",
              worker: "pool",
              message: `Agent "developer" on worker "pool": opencode cannot run as coding-agent at container: lacks model-provider (${reason})`,
            },
          ],
        ]);
      }
    }).pipe(Effect.scoped, Effect.timeout("10 seconds")),
);
