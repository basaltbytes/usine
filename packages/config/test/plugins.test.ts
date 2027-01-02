import { NodeServices } from "@effect/platform-node";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { assert, describe, expect, it } from "@effect/vitest";
import { OperatorLogin } from "@usine/core/operator";
import { PluginName } from "@usine/core/plugin";
import { MarcbachmannCelLayer, makeExpressionEngine } from "@usine/expression/marcbachmann-cel";
import { SecretId } from "@usine/plugin/host";
import { Context, DateTime, Effect, FileSystem, Layer, Logger, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { sqliteTempDirectory } from "../../../tooling/test/sqlite.mts";
import { replay } from "../src/configuration/commit.ts";
import { configurationEntities } from "../src/configuration/entities.ts";
import { sqliteConfigurationLayer } from "../src/configuration/sqlite/store.ts";
import {
  commit,
  Configuration,
  ConfigurationChange,
  configurationDiff,
  ConfigurationEntity,
  ConfigurationEntityId,
  ConfigurationEntityKey,
  ConfigurationInvalid,
  ConfigurationRevision,
  ConfigurationRevisionNumber,
  ConfigurationStore,
} from "../src/configuration/store.ts";
import { InstancePath } from "../src/file.ts";
import { LoadedInstance } from "../src/instance/instance.ts";
import { ConfigParser, makeConfigParser } from "../src/parser.ts";
import { makeStreamCatalog } from "../src/stream/stream.ts";
import { ConfigurationFolder } from "../src/configuration/folder.ts";
import { InstanceDirectory } from "@usine/core/instance";
import {
  type KnownPlugins,
  MOVED_POLL_INTERVAL_MESSAGE,
  PluginCatalog,
  MOVED_WEBHOOKS_MESSAGE,
  PluginEntry,
  pluginEntryProblems,
  PluginPackageName,
} from "../src/plugin/plugin.ts";
import {
  testGitHubPlugin,
  testParserLayer,
  testPlugins,
  testStreamCatalog,
  testStreamsLayer,
} from "./support/streams.ts";

/** A plugin installed in the instance folder, with a required secret. */
const sentry = {
  name: PluginName.make("sentry"),
  bundled: false,
  settings: Schema.Struct({
    organization: Schema.String,
    poll_minutes: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  }),
  secrets: [{ id: SecretId.make("token"), description: "Reads issues", required: true }],
};

const catalog: KnownPlugins = { ...testPlugins, plugins: [...testPlugins.plugins, sentry] };
const parser = makeConfigParser(makeExpressionEngine(), testStreamCatalog, catalog);
const file = InstancePath.make("usine.yaml");

const metadata = {
  actor: Option.some(OperatorLogin.make("operator")),
  message: Option.none(),
  time: DateTime.makeUnsafe("2026-12-01T12:00:00Z"),
};
const zero = ConfigurationRevisionNumber.make(0);

const parse = (lines: ReadonlyArray<string>) =>
  parser.parseUsineYaml(file, ["version: 1", "repos: []", ...lines].join("\n"));

/** Returns each problem of a failed parse as its path and message. */
const problemsOf = (lines: ReadonlyArray<string>) =>
  parse(lines).pipe(
    Effect.flip,
    Effect.map((error) => (error.details ?? []).map(({ path, message }) => [path, message])),
  );

const pluginKey = (name: string) =>
  ConfigurationEntityKey.make({ kind: "plugin", identifier: ConfigurationEntityId.make(name) });

/** The entities of an instance whose `usine.yaml` is `lines`, without agents or loops. */
const instanceEntities = (lines: ReadonlyArray<string>, agents: LoadedInstance["agents"] = []) =>
  Effect.map(parse(lines), (config) =>
    configurationEntities(
      LoadedInstance.make({
        config,
        agents,
        loops: [],
        warnings: [],
        invalidAgents: [],
        quarantinedLoops: [],
      }),
    ),
  );

/** Asserts that `usine.yaml` contents `lines` fail with `expected` problems. */
const expectProblems = (lines: ReadonlyArray<string>, expected: ReadonlyArray<unknown>) =>
  Effect.map(problemsOf(lines), (problems) => expect(problems).toEqual(expected));

describe("plugin entries", () => {
  it.effect("decodes an entry's settings with the plugin's schema, at their paths", () =>
    Effect.gen(function* () {
      const config = yield* parse([
        "plugins:",
        "  sentry:",
        '    package: "@usine/plugin-sentry"',
        "    secrets: { token: SENTRY_AUTH_TOKEN }",
        "    organization: acme",
        "    poll_minutes: 5",
      ]);
      const entry = config.plugins[PluginName.make("sentry")];
      assert(entry !== undefined);
      expect(entry.package).toEqual(Option.some("@usine/plugin-sentry"));
      expect(entry.secrets).toEqual({ token: "SENTRY_AUTH_TOKEN" });
      expect(entry.settings).toEqual({ organization: "acme", poll_minutes: 5 });

      yield* expectProblems(
        [
          "plugins:",
          "  sentry:",
          '    package: "@usine/plugin-sentry"',
          "    secrets: { token: SENTRY_AUTH_TOKEN }",
          "    organization: acme",
          "    poll_minutes: 0",
        ],
        [[["plugins", "sentry", "poll_minutes"], expect.any(String)]],
      );
    }),
  );

  it.effect("refuses an unknown setting, such as enabled under a bundled plugin", () =>
    Effect.gen(function* () {
      const problems = yield* problemsOf(["plugins:", "  github:", "    enabled: false"]);
      expect(problems.map(([path]) => path)).toEqual([["plugins", "github", "enabled"]]);
    }),
  );

  it.effect("refuses a package on a bundled plugin and a missing or undeclared secret", () =>
    expectProblems(
      [
        "plugins:",
        "  github:",
        '    package: "@usine/plugin-github"',
        "  sentry:",
        '    package: "@usine/plugin-sentry"',
        "    secrets: { client: SENTRY_CLIENT }",
        "    organization: acme",
      ],
      [
        [
          ["plugins", "github", "package"],
          "The plugin github ships with the server, so its entry has no package",
        ],
        [
          ["plugins", "sentry", "secrets", "token"],
          "The plugin sentry needs the secret token: map it to the environment variable that holds it",
        ],
        [["plugins", "sentry", "secrets", "client"], "The plugin sentry declares no secret client"],
      ],
    ),
  );

  it.effect("keeps the entry of a plugin that isn't loaded as written, and needs its package", () =>
    Effect.gen(function* () {
      const config = yield* parse([
        "plugins:",
        "  echo:",
        "    package: usine-plugin-echo",
        "    greeting: [not, checked]",
      ]);
      expect(config.plugins[PluginName.make("echo")]?.settings).toEqual({
        greeting: ["not", "checked"],
      });
      yield* expectProblems(
        ["plugins:", "  echo:", "    greeting: hello"],
        [
          [
            ["plugins", "echo", "package"],
            "Expected package: the plugin echo doesn't ship with the server, so its entry names the package installed in the instance folder",
          ],
        ],
      );
      // A bundled plugin has no package to name, also while it isn't loaded.
      const unloaded = makeConfigParser(makeExpressionEngine(), testStreamCatalog, {
        plugins: [],
        bundled: [testGitHubPlugin.name],
        loaded: [],
      });
      const bundled = yield* unloaded.parseUsineYaml(
        file,
        ["version: 1", "repos: []", "plugins:", "  github:", "    poll_interval: 30"].join("\n"),
      );
      expect(bundled.plugins[testGitHubPlugin.name]?.settings).toEqual({ poll_interval: 30 });
    }),
  );

  // The loader checks an entry against the manifest it just read, without the names of the others.
  it("refuses a package on a bundled plugin that only its manifest declares as bundled", () => {
    const entry = PluginEntry.make({
      package: Option.some(PluginPackageName.make("@usine/plugin-github")),
      settings: { poll_interval: 30 },
    });
    const problems = pluginEntryProblems(
      { plugins: [testGitHubPlugin], bundled: [] },
      testGitHubPlugin.name,
      entry,
    );
    expect(problems.map(({ path }) => path)).toEqual([["package"]]);
  });

  it.effect("refuses the settings that moved to the GitHub plugin with their new places", () =>
    Effect.gen(function* () {
      yield* expectProblems(
        ["settings:", "  poll_interval: 30"],
        [[["settings", "poll_interval"], MOVED_POLL_INTERVAL_MESSAGE]],
      );
      yield* expectProblems(
        ["webhooks:", "  mode: deliveries"],
        [[["webhooks"], MOVED_WEBHOOKS_MESSAGE]],
      );
    }),
  );

  it.effect(
    "stores each entry as a plugin entity with its settings beside package and secrets",
    () =>
      Effect.gen(function* () {
        const lines = [
          "plugins:",
          "  github:",
          "    poll_interval: 30",
          "  sentry:",
          '    package: "@usine/plugin-sentry"',
          "    secrets: { token: SENTRY_AUTH_TOKEN }",
          "    organization: acme",
        ];
        const entities = yield* instanceEntities(lines);
        expect(
          entities
            .filter(({ key }) => key.kind === "plugin")
            .map(({ key, value }) => [key.key, value]),
        ).toEqual([
          ["plugin:github", { poll_interval: 30 }],
          [
            "plugin:sentry",
            {
              package: "@usine/plugin-sentry",
              secrets: { token: "SENTRY_AUTH_TOKEN" },
              organization: "acme",
            },
          ],
        ]);
        const config = yield* parse(lines);
        const { configuration } = yield* commit(
          parser,
          Configuration.empty,
          zero,
          configurationDiff([], entities),
          metadata,
        );
        assert(Option.isSome(configuration.instance));
        expect(configuration.instance.value.config.plugins).toEqual(config.plugins);
      }),
  );

  it.effect("round-trips plugins through export and import as a table keyed by plugin name", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const folder = yield* ConfigurationFolder;
      const directory = yield* fs.makeTempDirectoryScoped();
      const root = InstanceDirectory.make(directory);
      const config = yield* parse([
        "plugins:",
        "  sentry:",
        '    package: "@usine/plugin-sentry"',
        "    secrets: { token: SENTRY_AUTH_TOKEN }",
        "    organization: acme",
        "    poll_minutes: 5",
      ]);
      const instance = LoadedInstance.make({
        config,
        agents: [],
        loops: [],
        warnings: [],
        invalidAgents: [],
        quarantinedLoops: [],
      });
      yield* folder.export(root, instance);
      const exported = yield* fs.readFileString(`${root}/usine.yaml`);
      expect(exported).toContain(
        'plugins:\n  sentry:\n    package: "@usine/plugin-sentry"\n    secrets:\n      token: SENTRY_AUTH_TOKEN\n    organization: acme\n    poll_minutes: 5\n',
      );
      const imported = yield* folder.load(root);
      expect(imported.config.plugins).toEqual(config.plugins);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ConfigurationFolder.layer.pipe(
          Layer.provide(Layer.succeed(ConfigParser, parser)),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  );

  it.effect(
    "refuses a save whose plugin entry is invalid at plugin:<name> and the setting's path",
    () =>
      Effect.gen(function* () {
        const entities = yield* instanceEntities([]);
        const { configuration } = yield* commit(
          parser,
          Configuration.empty,
          zero,
          configurationDiff([], entities),
          metadata,
        );
        const refused = yield* commit(
          parser,
          configuration,
          configuration.number,
          [
            ConfigurationChange.make({
              key: pluginKey("sentry"),
              before: Option.none(),
              after: Option.some({
                package: "@usine/plugin-sentry",
                secrets: { token: "SENTRY_AUTH_TOKEN" },
                organization: "acme",
                poll_minutes: "often",
              }),
            }),
          ],
          metadata,
        ).pipe(Effect.flip);
        assert(refused._tag === "ConfigurationInvalid");
        expect(
          refused.problems.map(({ file: at, details }) => [at, details?.map(({ path }) => path)]),
        ).toEqual([["plugin:sentry", [["poll_minutes"]]]]);
      }),
  );

  /** A configuration with the `developer` agent and the `usine.yaml` contents `lines`. */
  const withDeveloper = (lines: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const developer = yield* parser.parseAgentFile(
        InstancePath.make("agents/developer.md"),
        "---\nharness: codex\nmodel: gpt-6.1-sol\noptions: { effort: high }\n---\nWork.\n",
      );
      const config = yield* parse(lines);
      const entities = configurationEntities(
        LoadedInstance.make({
          config,
          agents: [developer],
          loops: [],
          warnings: [],
          invalidAgents: [],
          quarantinedLoops: [],
        }),
      );
      const { configuration } = yield* commit(
        parser,
        Configuration.empty,
        zero,
        configurationDiff([], entities),
        metadata,
      );
      return configuration;
    });

  /** The change that adds the loop `pings` on `stream`. */
  const loopOn = (stream: string) =>
    ConfigurationChange.make({
      key: ConfigurationEntityKey.make({
        kind: "loop",
        identifier: ConfigurationEntityId.make("pings"),
      }),
      before: Option.none(),
      after: Option.some({
        name: "pings",
        trigger: { on: stream },
        selector: { _tag: "None" },
        approval: "none",
        priority: { _tag: "None" },
        agent: "developer",
        step: "run",
        body: "Answer the ping.",
      }),
    });

  it.effect("refuses a loop on a stream of a plugin that the instance doesn't declare", () =>
    Effect.gen(function* () {
      const configuration = yield* withDeveloper([]);
      for (const stream of ["githb.issue", "echo.ping"]) {
        const refused = yield* commit(
          parser,
          configuration,
          configuration.number,
          [loopOn(stream)],
          metadata,
        ).pipe(Effect.flip);
        expect(refused._tag).toBe("ConfigurationInvalid");
        assert(refused._tag === "ConfigurationInvalid");
        const problems = refused.problems.flatMap(({ file: at, details }) =>
          (details ?? []).map(({ path, message }) => [at, path, message]),
        );
        expect(problems.filter(([, path]) => String(path) === "trigger,on")).toEqual([
          ["loops/pings.md", ["trigger", "on"], expect.stringContaining(`${stream} isn't one`)],
        ]);
      }
    }),
  );

  it.effect("quarantines a changed loop on a stream of a declared plugin that isn't loaded", () =>
    Effect.gen(function* () {
      const configuration = yield* withDeveloper([
        "plugins:",
        "  echo:",
        "    package: usine-plugin-echo",
      ]);
      const saved = yield* commit(
        parser,
        configuration,
        configuration.number,
        [loopOn("echo.ping")],
        metadata,
      );
      assert(Option.isSome(saved.configuration.instance));
      expect(saved.configuration.instance.value.loops).toEqual([]);
      expect(saved.configuration.instance.value.quarantinedLoops.map(({ file: at }) => at)).toEqual(
        ["loops/pings.md"],
      );
    }),
  );

  it.effect("quarantines a changed loop on a stream of a bundled plugin that isn't loaded", () =>
    Effect.gen(function* () {
      // A server whose schedule plugin didn't load holds neither its manifest nor its streams.
      const streams = yield* makeStreamCatalog(
        testStreamCatalog.streams.filter(({ name }) => name !== "schedule"),
      );
      const unloaded = makeConfigParser(makeExpressionEngine(), streams, {
        ...catalog,
        plugins: catalog.plugins.filter(({ name }) => name !== "schedule"),
        loaded: catalog.loaded.filter((name) => name !== "schedule"),
      });
      const configuration = yield* withDeveloper([]);
      const saved = yield* commit(
        unloaded,
        configuration,
        configuration.number,
        [loopOn("schedule")],
        metadata,
      );
      assert(Option.isSome(saved.configuration.instance));
      expect(saved.configuration.instance.value.quarantinedLoops.map(({ file: at }) => at)).toEqual(
        ["loops/pings.md"],
      );
    }),
  );
});

const StoredEntity = ConfigurationEntity.pipe(Schema.toCodecJson, Schema.fromJsonString);
const StoredRevision = ConfigurationRevision.pipe(Schema.toCodecJson, Schema.fromJsonString);

/**
 * Returns a value as an earlier version stored it: settings with `poll_interval` and `webhooks`,
 * and an agent with the coordinator and parent keys that usine now ignores.
 */
const withOldKeys = (kind: ConfigurationEntityKey["kind"], value: Schema.Json): Schema.Json => {
  const object = Schema.decodeUnknownOption(Schema.JsonObject);
  const fields = Option.getOrElse(object(value), (): Schema.JsonObject => ({}));
  if (kind === "agent")
    return {
      ...fields,
      coordinator: "session",
      parentModel: { _tag: "None" },
      parentEffort: { _tag: "None" },
    };
  if (kind !== "settings") return value;
  const settings = Option.getOrElse(object(fields.settings), (): Schema.JsonObject => ({}));
  return {
    ...fields,
    settings: { ...settings, poll_interval: 45 },
    webhooks: { mode: "endpoint", public_url: "https://usine.example.com" },
  };
};

/** The parser of a server that holds `catalog`, with the test streams. */
const parserWith = (catalog: KnownPlugins) =>
  ConfigParser.layer.pipe(
    Layer.provide(Layer.mergeAll(MarcbachmannCelLayer, testStreamsLayer)),
    Layer.provide(Layer.succeed(PluginCatalog, catalog)),
  );

/**
 * Writes a store into a new temporary folder and rewrites its settings, its agent, and revision 1
 * as an earlier version wrote them (see `withOldKeys`). Returns how to open the store with a
 * parser layer.
 */
const legacyStore = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* fs.makeTempDirectoryScoped({ directory: sqliteTempDirectory() });
  const sqlite = SqliteClient.layer({ filename: `${directory}/configuration.sqlite` });
  const openWith = (parserLayer: typeof testParserLayer) =>
    Effect.map(
      Layer.build(sqliteConfigurationLayer.pipe(Layer.provide(parserLayer), Layer.provide(sqlite))),
      (services) => Context.get(services, ConfigurationStore),
    );
  const store = yield* openWith(testParserLayer);
  const developer = yield* parser.parseAgentFile(
    InstancePath.make("agents/developer.md"),
    "---\nharness: codex\nmodel: gpt-6.1-sol\noptions: { effort: high }\n---\nImplement the issue.\n",
  );
  const entities = yield* instanceEntities([], [developer]);
  yield* store.commit({
    expected: zero,
    changes: configurationDiff([], entities),
    ...metadata,
  });

  const sqlServices = yield* Layer.build(sqlite);
  const sql = Context.get(sqlServices, SqlClient.SqlClient);
  const rows = yield* sql<{
    readonly key: string;
    readonly value: string;
  }>`SELECT key, value FROM usine_configuration_entities`;
  for (const row of rows) {
    const { key, value } = yield* Schema.decodeEffect(StoredEntity)(row.value);
    const legacy = yield* Schema.encodeEffect(StoredEntity)(
      ConfigurationEntity.make({ key, value: withOldKeys(key.kind, value) }),
    );
    yield* sql`UPDATE usine_configuration_entities SET value = ${legacy} WHERE key = ${row.key}`;
  }
  const [first] = yield* sql<{
    readonly value: string;
  }>`SELECT value FROM usine_configuration_revisions WHERE number = 1`;
  assert(first !== undefined);
  const revision = yield* Schema.decodeEffect(StoredRevision)(first.value);
  const legacyRevision = yield* Schema.encodeEffect(StoredRevision)(
    ConfigurationRevision.make({
      ...revision,
      changes: revision.changes.map((change) =>
        ConfigurationChange.make({
          ...change,
          after: Option.map(change.after, (value) => withOldKeys(change.key.kind, value)),
        }),
      ),
    }),
  );
  yield* sql`UPDATE usine_configuration_revisions SET value = ${legacyRevision} WHERE number = 1`;
  return { openWith };
});

it.live("moves stored GitHub keys to the github entry and removes ignored keys once", () =>
  Effect.gen(function* () {
    const { openWith } = yield* legacyStore;
    const logged: Array<unknown> = [];
    const open = openWith(testParserLayer).pipe(
      Effect.withLogger(
        Logger.make<unknown, void>(({ message }) => {
          logged.push(message);
        }),
      ),
    );
    const reopened = yield* open;
    // The github entry only gains the keys, so the log has no line for it.
    const changedKeys = () => logged.filter((line) => /stored keys/u.test(String(line)));
    const upgraded = [
      [
        "Removed stored keys that usine ignores",
        {
          revision: 2,
          entity: "agent:developer",
          removed: ["coordinator", "parentModel", "parentEffort"],
        },
      ],
      [
        "Moved stored keys",
        {
          revision: 2,
          entity: "settings:instance",
          moved: ["settings.poll_interval", "webhooks"],
        },
      ],
    ];
    expect(changedKeys()).toEqual(upgraded);
    const loaded = yield* reopened.read;
    expect(loaded.number).toBe(2);
    assert(Option.isSome(loaded.instance));
    const { config } = loaded.instance.value;
    expect(config.settings.ciPollInterval).toBe(45);
    const entry = config.plugins[PluginName.make("github")];
    assert(entry !== undefined);
    expect(entry.settings).toEqual({
      poll_interval: 45,
      webhooks: { mode: "endpoint", public_url: "https://usine.example.com" },
    });
    expect(entry.secrets).toEqual({ webhook_secret: "USINE_GITHUB_WEBHOOK_SECRET" });
    const upgrade = yield* reopened.revision(ConfigurationRevisionNumber.make(2));
    assert(Option.isSome(upgrade));
    expect(upgrade.value.changes.map(({ key }) => key.key).sort()).toEqual([
      "agent:developer",
      "plugin:github",
      "settings:instance",
    ]);
    expect(upgrade.value.message).toEqual(
      Option.some(
        "Removed coordinator, parent_model, and parent_effort, which usine ignores. Moved settings.poll_interval and webhooks to the github plugin's entry, and copied the interval to settings.ci_poll_interval",
      ),
    );

    // A second start finds nothing to move.
    const restarted = yield* open;
    expect(changedKeys()).toEqual(upgraded);
    const again = yield* restarted.read;
    expect(again.number).toBe(2);

    // The history that still holds the old keys replays to the stored configuration.
    let replayed = Configuration.empty;
    for (const stored of yield* reopened.list(Option.none()))
      replayed = (yield* replay(parser, replayed, replayed.number, stored.changes, stored))
        .configuration;
    expect(replayed.number).toBe(2);
    assert(Option.isSome(replayed.instance));
    expect(replayed.instance.value.config.plugins).toEqual(config.plugins);
    expect(replayed.instance.value.config.settings).toEqual(config.settings);
  }).pipe(Effect.scoped, Effect.timeout("10 seconds"), Effect.provide(NodeServices.layer)),
);

it.live("moves the GitHub keys of a store opened while the github plugin isn't loaded", () =>
  Effect.gen(function* () {
    const { openWith } = yield* legacyStore;
    // The server ships github, and the loader didn't load it: it holds no manifest of it.
    const store = yield* openWith(
      parserWith({
        ...testPlugins,
        plugins: testPlugins.plugins.filter(({ name }) => name !== "github"),
      }),
    );
    const loaded = yield* store.read;
    expect(loaded.number).toBe(2);
    assert(Option.isSome(loaded.instance));
    const entry = loaded.instance.value.config.plugins[PluginName.make("github")];
    assert(entry !== undefined);
    expect(entry.package).toEqual(Option.none());
    expect(entry.settings).toEqual({
      poll_interval: 45,
      webhooks: { mode: "endpoint", public_url: "https://usine.example.com" },
    });
  }).pipe(Effect.scoped, Effect.timeout("10 seconds"), Effect.provide(NodeServices.layer)),
);

it.live("moves the GitHub keys of a store that is invalid after the move for another reason", () =>
  Effect.gen(function* () {
    const { openWith } = yield* legacyStore;
    // A github plugin whose interval is a text refuses the entry that the move writes.
    const github = {
      ...testGitHubPlugin,
      settings: Schema.Struct({ poll_interval: Schema.String }),
    };
    const store = yield* openWith(
      parserWith({ plugins: [github], bundled: [github.name], loaded: [] }),
    );
    const refused = yield* store.read.pipe(Effect.flip);
    assert(Schema.is(ConfigurationInvalid)(refused.cause));
    const messages = refused.cause.problems
      .flatMap(({ message, details }) => [message, ...(details ?? []).map((at) => at.message)])
      .join("\n");
    expect(refused.cause.problems.map(({ file: at, details }) => [at, details?.[0]?.path])).toEqual(
      expect.arrayContaining([["plugin:github", ["poll_interval"]]]),
    );
    expect(messages).not.toContain("moved");
    const upgrade = yield* store.revision(ConfigurationRevisionNumber.make(2));
    assert(Option.isSome(upgrade));
    // Only the move is written: the agent keeps its ignored keys until the configuration is valid.
    expect(upgrade.value.changes.map(({ key }) => key.key).sort()).toEqual([
      "plugin:github",
      "settings:instance",
    ]);
    expect(upgrade.value.message).toEqual(
      Option.some(
        "Moved settings.poll_interval and webhooks to the github plugin's entry, and copied the interval to settings.ci_poll_interval",
      ),
    );
  }).pipe(Effect.scoped, Effect.timeout("10 seconds"), Effect.provide(NodeServices.layer)),
);

it.live("gives no github entry to a stored configuration without the moved keys", () =>
  Effect.gen(function* () {
    const services = yield* Layer.build(
      sqliteConfigurationLayer.pipe(
        Layer.provide(testParserLayer),
        Layer.provide(SqliteClient.layer({ filename: ":memory:" })),
      ),
    );
    const store = Context.get(services, ConfigurationStore);
    const entities = yield* instanceEntities([]);
    yield* store.commit({
      expected: zero,
      changes: configurationDiff([], entities),
      ...metadata,
    });
    const loaded = yield* store.read;
    expect(loaded.number).toBe(1);
    assert(Option.isSome(loaded.instance));
    expect(loaded.instance.value.config.plugins).toEqual({});
    expect(loaded.instance.value.config.settings.ciPollInterval).toBe(60);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
