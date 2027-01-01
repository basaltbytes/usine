import { sqliteTempDirectory } from "../../../tooling/test/sqlite.mts";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { MarcbachmannCelLayer } from "@usine/expression/marcbachmann-cel";
import { type EffectDefinition, EffectName } from "@usine/plugin/effect";
import type { StreamDescriptor } from "@usine/plugin/stream";
import type { ToolSpec } from "@usine/plugin/tool";
import { assert, describe, expect, it } from "@effect/vitest";
import {
  type Configuration,
  ConfigurationChange,
  ConfigurationEntity,
  ConfigurationEntityId,
  ConfigurationEntityKey,
  ConfigurationRevisionNumber,
  ConfigurationStore,
  commit,
  configurationDiff,
  configurationEntities,
  storedEntities,
  validateConfiguration,
} from "../src/configuration/store.ts";
import { parseConfigurationEntity } from "../src/configuration/format.ts";
import { sqliteConfigurationLayer } from "../src/configuration/sqlite/store.ts";
import { revertConfiguration } from "../src/configuration/revert.ts";
import { EffectRegistry } from "../src/effect.ts";
import { PluginCatalog } from "../src/plugin/plugin.ts";
import { StreamCatalog } from "../src/stream/catalog.ts";
import { InstancePath } from "../src/file.ts";
import { LoadedInstance } from "../src/instance/instance.ts";
import { ConfigParser, RETIRED_OUTCOME_LABELS_MESSAGE } from "../src/parser.ts";
import { ToolRegistry } from "../src/tool.ts";
import { PluginName } from "@usine/core/plugin";
import { ToolName } from "@usine/core/tool";
import { Context, Effect, FileSystem, Layer, Option, Result, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { testStreams } from "./support/streams.ts";
import {
  configLayer,
  heterogeneousSshYaml,
  metadata,
  twoWorkerYaml,
  zero,
} from "./support/worker-targeting.ts";

/** A tool without bounds, of a plugin that every server of these tests has loaded. */
const getIssue: ToolSpec = {
  name: ToolName.make("tracker.get_issue"),
  parameters: Schema.JsonObject,
  result: Schema.Json,
  acts: false,
  streams: "any",
  bounds: Option.none(),
  description: "Read an issue",
};

/** The settings of the tracker plugin, which refuses any other key. */
const isTrackerSettings = (settings: Schema.JsonObject) =>
  Result.isSuccess(
    Schema.decodeUnknownResult(Schema.Struct({ project: Schema.NonEmptyString }))(settings, {
      onExcessProperty: "error",
    }),
  );

/** An effect of the same plugin, which runs only when a run fails and needs a `project` setting. */
const trackerComment: EffectDefinition = {
  name: EffectName.make("tracker.comment"),
  args: Schema.Json,
  moments: ["failed"],
  streams: "any",
  templated: false,
  idempotent: true,
  revertible: false,
  instructions: Option.none(),
  plan: {
    check: (_args, { settings }) =>
      Option.exists(settings, isTrackerSettings)
        ? []
        : [{ path: [], message: "Invalid tracker settings" }],
    bind: () => Result.fail({ reason: "not run in this test" }),
  },
};

/**
 * Makes a SQLite store in a new temporary folder. Returns `open`, which opens it as a server that
 * has loaded the plugins of `streams`, with that server's parser, and `write`, which stores the
 * entities of changes without validation, as an earlier version could.
 */
const temporaryStore = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* fs.makeTempDirectoryScoped({ directory: sqliteTempDirectory() });
  const sqlite = SqliteClient.layer({ filename: `${directory}/configuration.sqlite` });
  const open = (streams: ReadonlyArray<StreamDescriptor>) =>
    Layer.build(
      sqliteConfigurationLayer.pipe(
        Layer.provideMerge(
          // Fresh, because the test's own parser knows every stream.
          Layer.fresh(ConfigParser.layer).pipe(
            Layer.provide(
              Layer.mergeAll(
                MarcbachmannCelLayer,
                StreamCatalog.make(streams),
                Layer.succeed(EffectRegistry, { specs: [trackerComment] }),
                Layer.succeed(ToolRegistry, [getIssue]),
                Layer.succeed(PluginCatalog, {
                  ...PluginCatalog.defaultValue(),
                  bundled: [PluginName.make("github")],
                }),
              ),
            ),
          ),
        ),
        Layer.provide(sqlite),
      ),
    ).pipe(
      Effect.map((services) => ({
        ...Context.get(services, ConfigurationStore),
        parser: Context.get(services, ConfigParser),
      })),
    );
  const write = Effect.fnUntraced(function* (changes: ReadonlyArray<ConfigurationChange>) {
    const services = yield* Layer.build(sqlite);
    const sql = Context.get(services, SqlClient.SqlClient);
    for (const { key, after } of changes)
      if (Option.isNone(after))
        yield* sql`DELETE FROM usine_configuration_entities WHERE key = ${key.key}`;
      else {
        const value = yield* Schema.encodeEffect(StoredEntity)(
          ConfigurationEntity.make({ key, value: after.value }),
        );
        yield* sql`UPDATE usine_configuration_entities SET value = ${value} WHERE key = ${key.key}`;
      }
  });
  return { open, write };
});

const StoredEntity = ConfigurationEntity.pipe(Schema.toCodecJson, Schema.fromJsonString);

/** The streams of a server whose GitHub plugin isn't loaded. */
const withoutGitHub = testStreams.filter(({ name }) => name === "schedule");

describe("stored loops whose plugin isn't loaded", () => {
  it.live("keeps the targets of a stored loop valid while its plugin isn't loaded", () =>
    Effect.gen(function* () {
      const { open } = yield* temporaryStore;
      const parser = yield* ConfigParser;
      const config = yield* parser.parseUsineYaml(
        InstancePath.make("usine.yaml"),
        heterogeneousSshYaml,
      );
      // pool-worker doesn't admit this agent, so only the loop's target makes it valid.
      const agent = yield* parser.parseAgentFile(
        InstancePath.make("agents/go-any.md"),
        "---\nharness: opencode\nmodel: opencode-go/glm-5.3\noptions: { effort: low }\n---\nWork.\n",
      );
      const loop = yield* parser.parseLoopFile(
        InstancePath.make("projects/app/loops/on-host.md"),
        "---\ntrigger:\n  on: github.issue\n  if: 'true'\nagent: go-any\nworkers: [dedicated-host]\n---\nWork.\n",
      );
      const entities = configurationEntities(
        LoadedInstance.make({
          config,
          agents: [agent],
          invalidAgents: [],
          loops: [loop],
          quarantinedLoops: [],
          warnings: [],
        }),
      );
      const loaded = yield* open(testStreams);
      yield* loaded.commit({
        expected: zero,
        changes: configurationDiff([], entities),
        ...metadata,
      });

      const unloaded = yield* open(withoutGitHub);
      const { instance, number } = yield* unloaded.read;
      assert(Option.isSome(instance));
      expect(instance.value.quarantinedLoops).toHaveLength(1);

      const changeOf = (kind: "agent" | "worker", identifier: string, workers?: Array<string>) => {
        const key = ConfigurationEntityKey.make({
          kind,
          identifier: ConfigurationEntityId.make(identifier),
        });
        const stored = entities.find((entry) => entry.key.key === key.key);
        assert(stored !== undefined);
        return ConfigurationChange.make({
          key,
          before: Option.some(stored.value),
          after:
            workers === undefined
              ? Option.none()
              : Option.some({ ...Object(stored.value), workers }),
        });
      };
      for (const { change, message } of [
        {
          change: changeOf("worker", "dedicated-host"),
          message: 'Unknown workers in workers: "dedicated-host"',
        },
        { change: changeOf("agent", "go-any", ["pool-worker"]), message: "do not overlap" },
      ]) {
        const refused = yield* unloaded
          .commit({ expected: number, changes: [change], ...metadata })
          .pipe(Effect.flip);
        assert(refused._tag === "ConfigurationInvalid");
        expect(refused.problems.map((problem) => problem.message).join("\n")).toContain(message);
      }

      // A worker that no loop targets can go, and the loop runs again once its plugin is back.
      yield* unloaded.commit({
        expected: number,
        changes: [changeOf("worker", "pool-worker")],
        ...metadata,
      });
      const restored = yield* (yield* open(testStreams)).read;
      assert(Option.isSome(restored.instance));
      expect(restored.instance.value.loops.map(({ name }) => name)).toEqual(["app/on-host"]);
    }).pipe(Effect.scoped, Effect.provide(configLayer)),
  );

  /** Stores `app/work`, on GitHub, for `worker-a`, and returns how to open its store. */
  const storedGitHubLoop = Effect.gen(function* () {
    const { open, write } = yield* temporaryStore;
    const parser = yield* ConfigParser;
    const entities = configurationEntities(
      LoadedInstance.make({
        config: yield* parser.parseUsineYaml(InstancePath.make("usine.yaml"), twoWorkerYaml),
        agents: [
          yield* parser.parseAgentFile(
            InstancePath.make("agents/dev.md"),
            "---\nharness: codex\nmodel: gpt-5\noptions: { effort: medium }\n---\nWork.\n",
          ),
        ],
        invalidAgents: [],
        loops: [
          yield* parser.parseLoopFile(
            InstancePath.make("projects/app/loops/work.md"),
            "---\ntrigger:\n  on: github.issue\n  if: 'true'\nagent: dev\nworkers: [worker-a]\n---\nWork.\n",
          ),
        ],
        quarantinedLoops: [],
        warnings: [],
      }),
    );
    const stored = (key: string) => {
      const found = entities.find((entity) => entity.key.key === key);
      assert(found !== undefined);
      return found;
    };
    const loop = stored("loop:app/work");
    /** Returns the change of the loop's fields to `fields`. */
    const edit = (fields: Schema.JsonObject) =>
      ConfigurationChange.make({
        key: loop.key,
        before: Option.some(loop.value),
        after: Option.some({ ...Object(loop.value), ...fields }),
      });
    return { open, write, entities, stored, loop, edit };
  });

  it.live("reverts a worker change of a stored loop while its plugin isn't loaded", () =>
    Effect.gen(function* () {
      const { open, entities, stored, edit } = yield* storedGitHubLoop;
      const added = stored("worker:worker-b");
      const loaded = yield* open(testStreams);
      yield* loaded.commit({
        expected: zero,
        changes: configurationDiff(
          [],
          entities.filter((entity) => entity !== added),
        ),
        ...metadata,
      });
      const target = yield* loaded.commit({
        expected: ConfigurationRevisionNumber.make(1),
        changes: [
          ConfigurationChange.make({
            key: added.key,
            before: Option.none(),
            after: Option.some(added.value),
          }),
          edit({ workers: ["worker-b"] }),
        ],
        ...metadata,
      });

      const unloaded = yield* open(withoutGitHub);
      const current = yield* unloaded.read;
      const history = yield* unloaded.list(Option.none());
      const changes = yield* revertConfiguration(target, history, current);
      yield* unloaded.commit({ expected: current.number, changes, ...metadata });

      const { instance } = yield* (yield* open(testStreams)).read;
      assert(Option.isSome(instance));
      expect(instance.value.config.workers.map(({ name }) => name)).toEqual(["worker-a"]);
      expect(instance.value.loops.map(({ name, workers }) => [name, workers])).toEqual([
        ["app/work", Option.some(["worker-a"])],
      ]);
    }).pipe(Effect.scoped, Effect.provide(configLayer)),
  );

  it.live("stores only a readable edit of a loop whose plugin isn't loaded", () =>
    Effect.gen(function* () {
      const { open, entities, loop, edit } = yield* storedGitHubLoop;
      yield* (yield* open(testStreams)).commit({
        expected: zero,
        changes: configurationDiff([], entities),
        ...metadata,
      });
      const unloaded = yield* open(withoutGitHub);
      const expected = ConfigurationRevisionNumber.make(1);

      const elsewhere = ConfigurationChange.make({
        key: ConfigurationEntityKey.make({
          kind: "loop",
          identifier: ConfigurationEntityId.make("other/work"),
        }),
        before: Option.none(),
        after: Option.some({ ...Object(loop.value), name: "other/work" }),
      });
      for (const { change, messages } of [
        { change: edit({ workers: [] }), messages: ["workers"] },
        { change: edit({ maxCycles: "many", extra: true }), messages: ["maxCycles", "extra"] },
        { change: edit({ outcomeLabels: ["review"] }), messages: [RETIRED_OUTCOME_LABELS_MESSAGE] },
        {
          change: edit({ name: "app/renamed" }),
          messages: ["Entity identifier does not match its name"],
        },
        { change: edit({ agent: "missing" }), messages: ['Unknown agent "missing"'] },
        { change: edit({ body: "Work on {{ item.number" }), messages: ["unclosed {{"] },
        { change: edit({ body: "Work on {{ }}" }), messages: ["an empty expression"] },
        {
          change: edit({ tools: ["tracker.get_issue", "tracker.get_issue"] }),
          messages: ["Duplicate tool tracker.get_issue"],
        },
        {
          change: edit({ tools: [{ use: "tracker.get_issue", with: { projects: ["app"] } }] }),
          messages: ["tracker.get_issue has no bounds"],
        },
        {
          change: edit({ effects: [{ use: "tracker.comment", on: ["start"], with: {} }] }),
          messages: ["Unsupported moment start"],
        },
        {
          change: edit({ effects: [{ use: "tracker.comment", on: ["failed"], with: {} }] }),
          messages: ["Invalid tracker settings"],
        },
        { change: elsewhere, messages: ["Expected a loop identifier in an existing project"] },
      ]) {
        const refused = yield* unloaded
          .commit({ expected, changes: [change], ...metadata })
          .pipe(Effect.flip);
        assert(refused._tag === "ConfigurationInvalid");
        expect(refused.problems.map(({ message }) => message)).toHaveLength(1);
        for (const message of messages) expect(refused.problems[0]?.message).toContain(message);
      }

      yield* unloaded.commit({
        expected,
        changes: [edit({ body: "Work carefully." })],
        ...metadata,
      });
      const { instance } = yield* (yield* open(testStreams)).read;
      assert(Option.isSome(instance));
      expect(instance.value.loops.map(({ name, body }) => [name, body])).toEqual([
        ["app/work", "Work carefully."],
      ]);
    }).pipe(Effect.scoped, Effect.provide(configLayer)),
  );

  it.live(
    "stores the tools and effects of loaded plugins on a loop whose plugin isn't loaded",
    () =>
      Effect.gen(function* () {
        const { open, entities, edit } = yield* storedGitHubLoop;
        yield* (yield* open(testStreams)).commit({
          expected: zero,
          changes: configurationDiff([], entities),
          ...metadata,
        });
        const tracker = ConfigurationChange.make({
          key: ConfigurationEntityKey.make({
            kind: "plugin",
            identifier: ConfigurationEntityId.make("tracker"),
          }),
          before: Option.none(),
          after: Option.some({ package: "usine-plugin-tracker", project: "app" }),
        });
        yield* (yield* open(withoutGitHub)).commit({
          expected: ConfigurationRevisionNumber.make(1),
          changes: [
            tracker,
            edit({
              tools: ["tracker.get_issue"],
              effects: [{ use: "tracker.comment", on: ["failed"], with: {} }],
            }),
          ],
          ...metadata,
        });
        const { instance } = yield* (yield* open(testStreams)).read;
        assert(Option.isSome(instance));
        expect(instance.value.quarantinedLoops).toEqual([]);
        expect(
          instance.value.loops.map(({ tools, effects }) => [
            tools,
            effects.map(({ use, on }) => [use, on]),
          ]),
        ).toEqual([[["tracker.get_issue"], [["tracker.comment", ["failed"]]]]]);
      }).pipe(Effect.scoped, Effect.provide(configLayer)),
  );

  // The plugin that isn't loaded could register the name, so only the read can refuse it.
  it.live.each([
    {
      name: "a tool",
      fields: { tools: ["github.get_issue"] },
      message: "Unknown tool github.get_issue",
      path: ["tools", 0],
    },
    {
      name: "an effect",
      fields: { effects: [{ use: "github.comment", on: ["failed"], with: {} }] },
      message: "Unknown effect github.comment",
      path: ["effects", 0, "use"],
    },
  ])(
    "quarantines a loop once its plugin loads without $name that a save allowed",
    ({ fields, message, path }) =>
      Effect.gen(function* () {
        const { open, entities, edit } = yield* storedGitHubLoop;
        yield* (yield* open(testStreams)).commit({
          expected: zero,
          changes: configurationDiff([], entities),
          ...metadata,
        });
        yield* (yield* open(withoutGitHub)).commit({
          expected: ConfigurationRevisionNumber.make(1),
          changes: [edit(fields)],
          ...metadata,
        });
        const { instance } = yield* (yield* open(testStreams)).read;
        assert(Option.isSome(instance));
        expect(instance.value.quarantinedLoops.map(({ error }) => error.details)).toEqual([
          [{ path, message }],
        ]);
      }).pipe(Effect.scoped, Effect.provide(configLayer)),
  );

  /** Stores the entities of `storedGitHubLoop` and an agent `second`, which no loop runs. */
  const storedWithSecondAgent = Effect.gen(function* () {
    const fixture = yield* storedGitHubLoop;
    const second = ConfigurationEntity.make({
      key: ConfigurationEntityKey.make({
        kind: "agent",
        identifier: ConfigurationEntityId.make("second"),
      }),
      value: { ...Object(fixture.stored("agent:dev").value), name: "second" },
    });
    yield* (yield* fixture.open(testStreams)).commit({
      expected: zero,
      changes: configurationDiff([], [...fixture.entities, second]),
      ...metadata,
    });
    return { ...fixture, second };
  });

  const removal = ({ key, value }: ConfigurationEntity) =>
    ConfigurationChange.make({ key, before: Option.some(value), after: Option.none() });
  const addition = ({ key, value }: ConfigurationEntity) =>
    ConfigurationChange.make({ key, before: Option.none(), after: Option.some(value) });

  type StoredFixture = Effect.Success<typeof storedWithSecondAgent>;

  // A save can't check what only the plugin knows, so the read must not depend on the save. Each
  // case breaks a loop while its plugin isn't loaded, with or without the save's agreement.
  it.live.each([
    {
      name: "a deleted worker",
      refused: true,
      message: 'Unknown workers in workers: "worker-a"',
      changesOf: ({ stored }: StoredFixture) => [removal(stored("worker:worker-a"))],
    },
    {
      name: "a reverted worker",
      refused: true,
      message: 'Unknown workers in workers: "worker-b"',
      changesOf: ({ stored, edit }: StoredFixture) => [
        edit({ workers: ["worker-b"] }),
        removal(stored("worker:worker-b")),
      ],
    },
    {
      name: "a deleted agent",
      refused: true,
      message: 'Unknown agent "dev"',
      changesOf: ({ stored }: StoredFixture) => [removal(stored("agent:dev"))],
    },
    {
      name: "a malformed prompt",
      refused: true,
      message: "unclosed {{",
      changesOf: ({ edit }: StoredFixture) => [edit({ body: "Work on {{ item.number" })],
    },
    {
      name: "an unknown prompt variable",
      refused: false,
      message: "missing",
      changesOf: ({ edit }: StoredFixture) => [edit({ body: "Try {{ item.missing }}" })],
    },
    {
      name: "an unknown trigger setting",
      refused: false,
      message: "cron",
      changesOf: ({ edit, loop }: StoredFixture) => [
        edit({ trigger: { ...Object(Object(loop.value).trigger), cron: "0 0 * * *" } }),
      ],
    },
  ])(
    "reads the configuration and quarantines its loop after $name",
    ({ refused, message, changesOf }) =>
      Effect.gen(function* () {
        const fixture = yield* storedWithSecondAgent;
        const { open, write, stored, loop, second } = fixture;
        const changes = changesOf(fixture);
        const unloaded = yield* open(withoutGitHub);
        const saved = yield* unloaded
          .commit({ expected: ConfigurationRevisionNumber.make(1), changes, ...metadata })
          .pipe(
            Effect.as(true),
            Effect.catchTag("ConfigurationInvalid", () => Effect.succeed(false)),
          );
        expect(saved).toBe(!refused);
        if (refused) yield* write(changes);

        const restored = yield* open(testStreams);
        const { instance, number } = yield* restored.read;
        assert(Option.isSome(instance));
        expect(instance.value.loops).toEqual([]);
        expect(
          instance.value.quarantinedLoops.map(({ file, error }) => [file, error.file]),
        ).toEqual([["projects/app/loops/work.md", "projects/app/loops/work.md"]]);
        expect(instance.value.quarantinedLoops[0]?.error.message).toContain(message);

        // The quarantined loop doesn't stop another save, or its revert over the same history.
        const target = yield* restored.commit({
          expected: number,
          changes: [
            addition(
              ConfigurationEntity.make({
                key: ConfigurationEntityKey.make({
                  kind: "worker",
                  identifier: ConfigurationEntityId.make("worker-c"),
                }),
                value: { ...Object(stored("worker:worker-a").value), name: "worker-c" },
              }),
            ),
          ],
          ...metadata,
        });
        const current = yield* restored.read;
        const history = yield* restored.list(Option.none());
        yield* restored.commit({
          expected: current.number,
          changes: yield* revertConfiguration(target, history, current),
          ...metadata,
        });

        // The operator reads the stored value and repairs it.
        const quarantined = yield* restored.read;
        assert(Option.isSome(quarantined.instance));
        const value = storedEntities(quarantined.instance.value).find(
          ({ key }) => key.key === loop.key.key,
        )?.value;
        assert(value !== undefined);
        const { workers: _workers, ...fields } = Object(loop.value);
        yield* restored.commit({
          expected: quarantined.number,
          changes: [
            ConfigurationChange.make({
              key: loop.key,
              before: Option.some(value),
              after: Option.some({ ...fields, agent: second.key.identifier }),
            }),
          ],
          ...metadata,
        });
        const repaired = yield* restored.read;
        assert(Option.isSome(repaired.instance));
        expect(repaired.instance.value.quarantinedLoops).toEqual([]);
        expect(repaired.instance.value.loops.map(({ agent }) => agent)).toEqual(["second"]);
      }).pipe(Effect.scoped, Effect.provide(configLayer)),
  );

  it.live("reports every problem of a quarantined loop", () =>
    Effect.gen(function* () {
      const { open, write, stored, edit } = yield* storedWithSecondAgent;
      yield* write([removal(stored("project:app")), edit({ agent: "missing" })]);
      const { instance } = yield* (yield* open(testStreams)).read;
      assert(Option.isSome(instance));
      const unknownAgent = expect.stringMatching(/^Unknown agent "missing"/);
      const noProject = "Expected a loop identifier in an existing project: project/loop";
      const error = instance.value.quarantinedLoops[0]?.error;
      expect(error?.details).toEqual([
        { path: ["agent"], message: unknownAgent },
        { path: [], message: noProject },
      ]);
      expect(error?.message.split("\n")).toEqual([unknownAgent, noProject]);
    }).pipe(Effect.scoped, Effect.provide(configLayer)),
  );

  it.effect("refuses an invalid loop in a checked draft, with the problems of the rest", () =>
    Effect.gen(function* () {
      const parser = yield* ConfigParser;
      const { entities, loop } = yield* storedGitHubLoop;
      const draft = entities.map((entity) =>
        entity === loop
          ? ConfigurationEntity.make({
              key: loop.key,
              value: { ...Object(loop.value), agent: "missing" },
            })
          : entity,
      );
      const messages = (candidate: ReadonlyArray<ConfigurationEntity>) =>
        validateConfiguration(parser, candidate).pipe(
          Effect.flip,
          Effect.map(({ problems }) => problems.map(({ message }) => message)),
        );
      const unknownAgent = expect.stringContaining('Unknown agent "missing"');
      const alone = yield* messages(draft);
      expect(alone).toEqual([unknownAgent]);
      const misnamed = draft.map((entity) =>
        entity.key.kind === "agent"
          ? ConfigurationEntity.make({
              key: entity.key,
              value: { ...Object(entity.value), name: "other" },
            })
          : entity,
      );
      const together = yield* messages(misnamed);
      expect(together).toEqual(["Entity identifier does not match its name", unknownAgent]);
    }).pipe(Effect.scoped, Effect.provide(configLayer)),
  );

  it.live("refuses to delete the agent that an unloaded edit gave to a loop", () =>
    Effect.gen(function* () {
      const { open, stored, edit, second } = yield* storedWithSecondAgent;
      const unloaded = yield* open(withoutGitHub);
      yield* unloaded.commit({
        expected: ConfigurationRevisionNumber.make(1),
        changes: [edit({ agent: "second" })],
        ...metadata,
      });
      const expected = ConfigurationRevisionNumber.make(2);
      const refused = yield* unloaded
        .commit({ expected, changes: [removal(second)], ...metadata })
        .pipe(Effect.flip);
      assert(refused._tag === "ConfigurationInvalid");
      expect(refused.problems.map(({ message }) => message)).toEqual([
        expect.stringContaining('Unknown agent "second"'),
      ]);
      yield* unloaded.commit({ expected, changes: [removal(stored("agent:dev"))], ...metadata });
      const { instance } = yield* (yield* open(testStreams)).read;
      assert(Option.isSome(instance));
      expect(instance.value.loops.map(({ agent }) => agent)).toEqual(["second"]);
    }).pipe(Effect.scoped, Effect.provide(configLayer)),
  );

  // The plugin gives `item` a default when it's loaded, so the recorded values of the loop don't
  // chain through its rules.
  it.live("reverts a later revision after two Markdown saves without the loop's plugin", () =>
    Effect.gen(function* () {
      const { open, loop, second } = yield* storedWithSecondAgent;
      const unloaded = yield* open(withoutGitHub);
      const storedValue = ({ instance }: Configuration, { key }: ConfigurationEntity) =>
        Option.flatMap(instance, (loaded) =>
          Option.map(
            Option.fromUndefinedOr(
              storedEntities(loaded).find((entity) => entity.key.key === key.key),
            ),
            ({ value }) => value,
          ),
        );
      for (const body of ["Work.", "Edited."]) {
        const current = yield* unloaded.read;
        const { value } = yield* parseConfigurationEntity(
          unloaded.parser,
          loop.key,
          `---\ntrigger:\n  on: github.issue\n  if: 'true'\nagent: dev\n---\n${body}\n`,
        );
        yield* unloaded.commit({
          expected: current.number,
          changes: [
            ConfigurationChange.make({
              key: loop.key,
              before: storedValue(current, loop),
              after: Option.some(value),
            }),
          ],
          ...metadata,
        });
      }

      const restored = yield* open(testStreams);
      const target = yield* restored.commit({
        expected: ConfigurationRevisionNumber.make(3),
        changes: [removal(second)],
        ...metadata,
      });
      const current = yield* restored.read;
      const history = yield* restored.list(Option.none());
      yield* restored.commit({
        expected: current.number,
        changes: yield* revertConfiguration(target, history, current),
        ...metadata,
      });
      const reverted = yield* restored.read;
      expect(storedValue(reverted, second)).toEqual(Option.some(second.value));
      assert(Option.isSome(reverted.instance));
      expect(reverted.instance.value.loops.map(({ body }) => body)).toEqual(["Edited.\n"]);
    }).pipe(Effect.scoped, Effect.provide(configLayer)),
  );

  // The read quarantines the loop for a worker that was already missing. That must not hide what a
  // later save takes away from the same list.
  it.live("refuses to take another worker from a loop that already lacks one", () =>
    Effect.gen(function* () {
      const { open, write, stored, edit } = yield* storedWithSecondAgent;
      yield* write([edit({ workers: ["missing", "worker-a"] })]);
      const store = yield* open(testStreams);
      const current = yield* store.read;
      const save = (change: ConfigurationChange) =>
        commit(store.parser, current, current.number, [change], metadata);
      const dev = stored("agent:dev");
      const target = (workers: ReadonlyArray<string>) =>
        ConfigurationChange.make({
          key: dev.key,
          before: Option.some(dev.value),
          after: Option.some({ ...Object(dev.value), workers }),
        });
      for (const { change, message } of [
        {
          change: removal(stored("worker:worker-a")),
          message: /^Unknown workers in workers: "worker-a"\..* remove them from the loop\.$/,
        },
        {
          change: target(["worker-b"]),
          message: /^Loop workers .* do not overlap with agent "dev"/,
        },
      ]) {
        const refused = yield* save(change).pipe(Effect.flip);
        assert(refused._tag === "ConfigurationInvalid");
        expect(refused.problems.map((problem) => problem.message)).toEqual([
          expect.stringMatching(message),
        ]);
      }
      yield* save(target(["worker-a"]));
      yield* save(removal(stored("worker:worker-b")));
    }).pipe(Effect.scoped, Effect.provide(configLayer)),
  );

  it.live("saves other changes while a loop and its agent already target different workers", () =>
    Effect.gen(function* () {
      const { open, write, stored, edit, second } = yield* storedWithSecondAgent;
      const dev = stored("agent:dev");
      yield* write([
        edit({ workers: ["worker-a"] }),
        ConfigurationChange.make({
          key: dev.key,
          before: Option.some(dev.value),
          after: Option.some({ ...Object(dev.value), workers: ["worker-b"] }),
        }),
      ]);
      const store = yield* open(testStreams);
      const current = yield* store.read;
      assert(Option.isSome(current.instance));
      expect(current.instance.value.quarantinedLoops).toHaveLength(1);
      yield* store.commit({ expected: current.number, changes: [removal(second)], ...metadata });
    }).pipe(Effect.scoped, Effect.provide(configLayer)),
  );

  it.live("runs a quarantined loop again from the save that restores its agent", () =>
    Effect.gen(function* () {
      const { open, write, stored } = yield* storedWithSecondAgent;
      const dev = stored("agent:dev");
      yield* write([removal(dev)]);
      const store = yield* open(testStreams);
      const current = yield* store.read;
      const save = (change: ConfigurationChange) =>
        commit(store.parser, current, current.number, [change], metadata);

      // The loop already lacks its agent, and this save takes away its worker too.
      const refused = yield* save(removal(stored("worker:worker-a"))).pipe(Effect.flip);
      assert(refused._tag === "ConfigurationInvalid");
      expect(refused.problems.map(({ message }) => message)).toEqual([
        expect.stringMatching(/^Unknown workers in workers: "worker-a"/),
      ]);

      const { configuration, revision } = yield* save(addition(dev));
      assert(Option.isSome(configuration.instance));
      expect(configuration.instance.value.quarantinedLoops).toEqual([]);
      expect(configuration.instance.value.loops.map(({ name }) => name)).toEqual(["app/work"]);
      expect(revision.changes.map(({ key }) => key.key)).toEqual(["agent:dev"]);
    }).pipe(Effect.scoped, Effect.provide(configLayer)),
  );

  it.live("refuses an entity whose name or project doesn't match its identifier", () =>
    Effect.gen(function* () {
      const { open, entities, stored, loop } = yield* storedGitHubLoop;
      const store = yield* open(testStreams);
      yield* store.commit({
        expected: zero,
        changes: configurationDiff([], entities),
        ...metadata,
      });
      const added = (kind: "agent" | "loop", identifier: string, value: Schema.Json) =>
        ConfigurationChange.make({
          key: ConfigurationEntityKey.make({
            kind,
            identifier: ConfigurationEntityId.make(identifier),
          }),
          before: Option.none(),
          after: Option.some(value),
        });
      for (const { change, message } of [
        {
          change: added("agent", "copy", stored("agent:dev").value),
          message: "Entity identifier does not match its name",
        },
        {
          change: added("loop", "other/work", { ...Object(loop.value), name: "other/work" }),
          message: "Expected a loop identifier in an existing project: project/loop",
        },
        {
          change: added("loop", "app/Bad Name", loop.value),
          message: "Expected a loop name or project/loop identifier",
        },
        {
          // The save leaves the loop as it is, and takes away its project.
          change: removal(stored("project:app")),
          message: "Expected a loop identifier in an existing project: project/loop",
        },
      ]) {
        const refused = yield* store
          .commit({
            expected: ConfigurationRevisionNumber.make(1),
            changes: [change],
            ...metadata,
          })
          .pipe(Effect.flip);
        assert(refused._tag === "ConfigurationInvalid");
        expect(refused.problems.map((problem) => problem.message)).toEqual([message]);
      }
    }).pipe(Effect.scoped, Effect.provide(configLayer)),
  );
});
