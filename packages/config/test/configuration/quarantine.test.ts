import { NodeServices } from "@effect/platform-node";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { assert, describe, expect, it } from "@effect/vitest";
import {
  Environment,
  ObjectField,
  ObjectType,
  TypeReference,
  Variable,
} from "@usine/core/expression";
import { jsonKey } from "@usine/core/json-key";
import { PluginName, StreamName } from "@usine/core/plugin";
import { MarcbachmannCelLayer } from "@usine/expression/marcbachmann-cel";
import { SecretId } from "@usine/plugin/host";
import type { StreamDescriptor } from "@usine/plugin/stream";
import { Context, Effect, FileSystem, Layer, Logger, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { sqliteTempDirectory } from "../../../../tooling/test/sqlite.mts";
import {
  type Configuration,
  ConfigurationChange,
  type ConfigurationEntity,
  ConfigurationEntityId,
  ConfigurationEntityKey,
  type ConfigurationEntityKind,
  ConfigurationInvalid,
  ConfigurationStore,
  storedEntities,
} from "../../src/configuration/store.ts";
import { commit } from "../../src/configuration/commit.ts";
import { sqliteConfigurationLayer } from "../../src/configuration/sqlite/store.ts";
import { EffectRegistry } from "../../src/effect.ts";
import { ConfigParser } from "../../src/parser.ts";
import { type KnownPlugin, PluginCatalog } from "../../src/plugin/plugin.ts";
import { StreamCatalog } from "../../src/stream/catalog.ts";
import { testPlugins, testStreams } from "../support/streams.ts";
import { metadata, zero } from "./support.ts";

const echoName = PluginName.make("echo");

/** A stream of echo whose items have the `field`. */
const ping = (field: string): StreamDescriptor => {
  const issue = testStreams.find(({ name }) => name === "github.issue");
  assert(issue !== undefined);
  return {
    ...issue,
    name: StreamName.make("echo.ping"),
    label: "ping",
    environment: Environment.make({
      types: [
        ObjectType.make({
          name: "Ping",
          fields: [
            ObjectField.make({ name: field, type: TypeReference.make("string"), nullable: false }),
          ],
        }),
      ],
      variables: [Variable.make({ name: "item", type: TypeReference.make("Ping") })],
    }),
  };
};

const echo: KnownPlugin = {
  name: echoName,
  bundled: false,
  settings: Schema.Struct({ greeting: Schema.String }),
  secrets: [],
};

interface Server {
  /** The streams of the plugins that are loaded. */
  readonly streams: ReadonlyArray<StreamDescriptor>;
  /** The manifests that the server imported beside the bundled ones. */
  readonly plugins: ReadonlyArray<KnownPlugin>;
  /** The plugins that the server loaded beside the bundled ones. */
  readonly running: ReadonlyArray<PluginName>;
}

const loaded: Server = {
  streams: [...testStreams, ping("text")],
  plugins: [echo],
  running: [echoName],
};
/** A server whose echo has no streams. */
const streamless: Server = { ...loaded, streams: testStreams };
/** A server with a stream of its own, which belongs to no plugin. */
const withOwnStream: Server = {
  ...loaded,
  streams: [...loaded.streams, { ...ping("text"), name: StreamName.make("usine.run") }],
};
/** A server that can't import echo. */
const unloaded: Server = { streams: testStreams, plugins: [], running: [] };
/** A server whose echo refuses its stored entry, which maps no secret. */
const refusing: Server = {
  streams: testStreams,
  plugins: [
    {
      ...echo,
      secrets: [{ id: SecretId.make("token"), description: "Signs pings", required: true }],
    },
  ],
  running: [],
};

const change = (
  kind: ConfigurationEntityKind,
  identifier: string,
  after: Schema.Json,
  before?: Schema.Json,
) =>
  ConfigurationChange.make({
    key: ConfigurationEntityKey.make({ kind, identifier: ConfigurationEntityId.make(identifier) }),
    before: Option.fromUndefinedOr(before),
    after: Option.some(after),
  });

const removal = ({ key, value }: ConfigurationEntity) =>
  ConfigurationChange.make({ key, before: Option.some(value), after: Option.none() });

const rule = {
  name: "ready",
  scope: { _tag: "Instance" },
  trigger: { on: "echo.ping", if: "item.text == 'ready'" },
  instruction: "Answer the ping.",
  paused: true,
  max_cycles: 3,
};
const entry = { package: "usine-plugin-echo", greeting: "hello" };

const instanceOf = ({ instance }: Configuration) => {
  assert(Option.isSome(instance));
  return instance.value;
};
const storedEntity = (configuration: Configuration, key: string) => {
  const entity = storedEntities(instanceOf(configuration)).find((stored) => stored.key.key === key);
  assert(entity !== undefined, key);
  return entity;
};
const quarantined = (configuration: Configuration) =>
  instanceOf(configuration).quarantinedRules.map(({ entity, error }) => [
    entity.key.key,
    error.message,
    error.details?.map(({ path }) => path),
  ]);

/** Reads the configuration of `store` and returns it with the warnings that the read logs. */
const readWithWarnings = (store: ConfigurationStore["Service"]) =>
  Effect.gen(function* () {
    const warnings: Array<unknown> = [];
    const logger = Logger.make<unknown, void>(({ logLevel, message }) => {
      if (logLevel === "Warn") warnings.push(message);
    });
    const configuration = yield* store.read.pipe(Effect.withLogger(logger));
    return { configuration, warnings };
  });

/** Provides the parser of `server`. */
const parserLayer = ({ streams, plugins, running }: Server) =>
  Layer.fresh(ConfigParser.layer).pipe(
    Layer.provide(
      Layer.mergeAll(
        MarcbachmannCelLayer,
        StreamCatalog.make(streams),
        Layer.succeed(EffectRegistry, { specs: [] }),
        Layer.succeed(PluginCatalog, {
          ...testPlugins,
          plugins: [
            ...testPlugins.plugins.filter(
              ({ name }) => !plugins.some((plugin) => plugin.name === name),
            ),
            ...plugins,
          ],
          loaded: [...testPlugins.loaded, ...running],
        }),
      ),
    ),
  );

const parserOf = (server: Server) =>
  Effect.map(Layer.build(parserLayer(server)), Context.get(ConfigParser));

/** Stores a configuration with echo's entry and a paused rule, and returns how to open its store. */
const storedEcho = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* fs.makeTempDirectoryScoped({ directory: sqliteTempDirectory() });
  const sqlite = SqliteClient.layer({ filename: `${directory}/configuration.sqlite` });
  const open = (server: Server) =>
    Layer.build(
      sqliteConfigurationLayer.pipe(Layer.provide(parserLayer(server)), Layer.provide(sqlite)),
    ).pipe(Effect.map((services) => Context.get(services, ConfigurationStore)));
  const store = yield* open(loaded);
  yield* store.commit({
    expected: zero,
    changes: [
      change("settings", "instance", { version: 2, settings: {} }),
      change("worker", "local", { name: "local", kind: "local" }),
      change("repository", "acme/app", { name: "acme/app" }),
      change("project", "app", { id: "app", name: "App", repositories: ["acme/app"] }),
      change("plugin", "echo", entry),
      change("plugin", "github", { poll_interval: 30 }),
      change("rule", "ready", rule),
    ],
    ...metadata,
  });
  const database = yield* Layer.build(sqlite);
  const sql = Context.get(database, SqlClient.SqlClient);
  /** Writes `value` at `path` of the stored value of `key`, without validation. */
  const write = (key: string, path: string, value: string) =>
    sql`UPDATE usine_configuration_entities SET value = json_set(value, ${`$.value.${path}`}, json(${value})) WHERE key = ${key}`;
  return { open, write };
});

/** Returns the file and the field paths of each problem that refuses a save of `changes`. */
const refusals = (
  store: ConfigurationStore["Service"],
  changes: ReadonlyArray<ConfigurationChange>,
) =>
  Effect.gen(function* () {
    const { number } = yield* store.read;
    const error = yield* store.commit({ expected: number, changes, ...metadata }).pipe(Effect.flip);
    assert(error._tag === "ConfigurationInvalid");
    return error.problems.map(({ file, details }) => [
      file,
      ...(details ?? []).map(({ path }) => path.join(".")),
    ]);
  });

const label = (name: string) => change("label", `app/${name}`, { name });

describe("a stored configuration that a plugin no longer accepts", () => {
  it.live("keeps a rule as written until its plugin loads again, without a revision", () =>
    Effect.gen(function* () {
      const { open } = yield* storedEcho;
      const store = yield* open(unloaded);
      const { configuration: without, warnings } = yield* readWithWarnings(store);
      expect(instanceOf(without).config.rules).toEqual([]);
      expect(quarantined(without)).toEqual([
        ["rule:ready", "The plugin of echo.ping isn't loaded.", [["trigger", "on"]]],
      ]);
      // Both apps choose the title of the problem from the stage.
      expect(instanceOf(without).quarantinedRules.map(({ error }) => error.stage)).toEqual([
        "plugin",
      ]);
      expect(warnings).toEqual([
        [
          "Quarantined a stored supervisor rule that validation rejects; it starts no turn",
          { entity: "rule:ready", message: "The plugin of echo.ping isn't loaded." },
        ],
      ]);
      expect(
        storedEntities(instanceOf(without)).find(({ key }) => key.kind === "rule")?.value,
      ).toEqual(rule);

      const reopened = yield* open(loaded);
      const { configuration: restored, warnings: none } = yield* readWithWarnings(reopened);
      expect(none).toEqual([]);
      expect(restored.number).toBe(1);
      expect(quarantined(restored)).toEqual([]);
      expect(instanceOf(restored).config.rules.map(({ name, paused }) => [name, paused])).toEqual([
        ["ready", true],
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // The loop showed the registered streams and asked to fix a file that was correct.
  it.live("names the plugin of a loop, and the registered streams only for an unknown stream", () =>
    Effect.gen(function* () {
      const { open, write } = yield* storedEcho;
      const loop = (name: string) =>
        change("loop", name, {
          name,
          trigger: { on: "echo.ping", if: "item.text == 'ready'" },
          selector: { _tag: "None" },
          approval: "none",
          priority: { _tag: "None" },
          agent: "developer",
          step: "run",
          body: "Answer the ping.",
        });
      const first = yield* open(loaded);
      yield* first.commit({
        expected: (yield* first.read).number,
        changes: [
          change("agent", "developer", {
            name: "developer",
            harness: "codex",
            model: "gpt-6.1-sol",
            options: { effort: "high" },
            persona: "Work.",
          }),
          loop("app/pings"),
          loop("app/unknown"),
          loop("app/retired"),
        ],
        ...metadata,
      });
      // The project app is stored, but no plugin has that name.
      yield* write("loop:app/unknown", "trigger.on", '"app.issue"');
      yield* write("loop:app/retired", "outcomeLabels", '["review"]');

      const store = yield* open(unloaded);
      const { configuration, warnings } = yield* readWithWarnings(store);
      const loops = (found: Configuration) =>
        Object.fromEntries(
          instanceOf(found).quarantinedLoops.map(({ file, error }) => [file, error]),
        );
      const waiting = {
        stage: "plugin",
        message: "The plugin of echo.ping isn't loaded.",
        details: [{ path: ["trigger", "on"] }],
      };
      const unknown = {
        stage: "schema",
        message: expect.stringContaining("Expected a registered stream: github.issue"),
      };
      // The operator must rewrite this loop, so its removed key comes before the plugin.
      const retired = {
        stage: "schema",
        message: expect.stringMatching(/^outcome_labels was removed\./u),
      };
      expect(loops(configuration)).toMatchObject({
        "projects/app/loops/pings.md": waiting,
        "projects/app/loops/unknown.md": unknown,
        "projects/app/loops/retired.md": retired,
      });
      expect(warnings).toContainEqual([
        "A stored loop isn't loaded",
        { file: "projects/app/loops/pings.md", message: waiting.message },
      ]);

      // A save validates the quarantined loops again, and returns what the instance then shows.
      const parser = yield* parserOf(unloaded);
      const saved = yield* commit(
        parser,
        configuration,
        configuration.number,
        [label("ready")],
        metadata,
      );
      expect(loops(saved.configuration)).toMatchObject({
        "projects/app/loops/pings.md": waiting,
        "projects/app/loops/unknown.md": unknown,
        "projects/app/loops/retired.md": retired,
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("quarantines a rule whose condition reads a field that the stream no longer has", () =>
    Effect.gen(function* () {
      const { open } = yield* storedEcho;
      const store = yield* open({ ...loaded, streams: [...testStreams, ping("body")] });
      const read = yield* store.read;
      const [found] = instanceOf(read).quarantinedRules;
      expect(found?.error.stage).toBe("expression");
      expect(found?.error.details?.map(({ path }) => path)).toEqual([["trigger", "if"]]);
      // The rule stops no save that leaves it alone.
      const saved = yield* store.commit({
        expected: read.number,
        changes: [label("ready")],
        ...metadata,
      });
      expect(saved.changes.map(({ key }) => key.key)).toEqual(["label:app/ready"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("reads an entry that its plugin refuses, unless the plugin ships with the server", () =>
    Effect.gen(function* () {
      const { open } = yield* storedEcho;
      const store = yield* open(refusing);
      const { configuration, warnings } = yield* readWithWarnings(store);
      expect(instanceOf(configuration).config.plugins[echoName]?.settings).toEqual({
        greeting: "hello",
      });
      expect(warnings).toContainEqual([
        "Kept a stored plugin entry that its plugin refuses",
        {
          entity: "plugin:echo",
          problems: [
            "secrets.token: The plugin echo needs the secret token: map it to the environment variable that holds it",
          ],
        },
      ]);

      const github: KnownPlugin = {
        name: PluginName.make("github"),
        bundled: true,
        settings: Schema.Struct({ poll_interval: Schema.String }),
        secrets: [],
      };
      const error = yield* (yield* open({
        ...loaded,
        plugins: [...loaded.plugins, github],
      })).read.pipe(Effect.flip);
      assert(error.cause instanceof Error && "problems" in error.cause);
      expect(error.cause.problems).toMatchObject([
        { file: "plugin:github", details: [{ path: ["poll_interval"] }] },
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("refuses a save only for the rules and entries that it writes", () =>
    Effect.gen(function* () {
      const { open } = yield* storedEcho;
      const store = yield* open(refusing);
      const saved = yield* store.commit({
        expected: (yield* store.read).number,
        changes: [
          label("ready"),
          // Only a new rule must start paused: a plugin can have a setting of the same name.
          change("plugin", "pager", { package: "usine-plugin-pager", paused: false }),
        ],
        ...metadata,
      });
      expect(saved.changes.map(({ key }) => key.key).sort()).toEqual([
        "label:app/ready",
        "plugin:pager",
      ]);

      const on = (stream: string) => ({ ...rule, trigger: { on: stream, if: "true" } });
      for (const { changes, refused } of [
        {
          changes: [change("rule", "ready", on("ecoh.ping"), rule)],
          refused: [["rule:ready", "trigger.on"]],
        },
        {
          changes: [change("plugin", "echo", { ...entry, greeting: "hi" }, entry)],
          refused: [["plugin:echo", "secrets.token"]],
        },
        {
          // A new rule starts paused, also while its plugin isn't loaded.
          changes: [change("rule", "new", { ...on("echo.ping"), name: "new", paused: false })],
          refused: [["rule:new"]],
        },
        {
          changes: [change("rule", "new", { ...on("echo.ping"), name: "other" })],
          refused: [["rule:new"]],
        },
        {
          // Each wrong field is a problem of its own, so that the editor marks them all.
          changes: [
            change("rule", "new", {
              ...on("echo.ping"),
              name: "new",
              instruction: "",
              cron: "0 9",
            }),
          ],
          refused: [
            ["rule:new", "cron"],
            ["rule:new", "instruction"],
          ],
        },
      ]) {
        const found = yield* refusals(store, changes);
        expect(found).toEqual(refused);
      }

      // The rule's plugin has an entry, so the edit is stored and checked once the plugin loads.
      yield* store.commit({
        expected: saved.number,
        changes: [change("rule", "ready", { ...on("echo.ping"), paused: false }, rule)],
        ...metadata,
      });
      const restored = yield* (yield* open(loaded)).read;
      expect(
        instanceOf(restored).config.rules.map(({ trigger, paused }) => [trigger.if, paused]),
      ).toEqual([["true", false]]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("still refuses a save that removes the project of a loaded rule", () =>
    Effect.gen(function* () {
      const { open } = yield* storedEcho;
      const store = yield* open(loaded);
      const scoped = { ...rule, scope: { _tag: "Project", project: "app" } };
      yield* store.commit({
        expected: (yield* store.read).number,
        changes: [change("rule", "ready", scoped, rule)],
        ...metadata,
      });
      const current = yield* store.read;
      const project = storedEntity(current, "project:app");
      const refused = yield* refusals(store, [removal(project)]);
      expect(refused).toEqual([["rule:ready", "scope.project"]]);
      const renamed = { id: "other", name: "App", repositories: ["acme/app"] };
      const mismatched = yield* refusals(store, [change("project", "app", renamed, project.value)]);
      expect(mismatched).toEqual([["project:app"], ["rule:ready", "scope.project"]]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("accepts a rule on a plugin that isn't loaded only if the save leaves its entry", () =>
    Effect.gen(function* () {
      const { open } = yield* storedEcho;
      const store = yield* open(unloaded);
      const page = { ...rule, name: "page", trigger: { on: "pager.ping", if: "true" } };
      yield* store.commit({
        expected: (yield* store.read).number,
        changes: [
          change("plugin", "pager", { package: "usine-plugin-pager" }),
          change("rule", "page", page),
        ],
        ...metadata,
      });
      const current = yield* store.read;
      expect(quarantined(current).map(([key]) => key)).toEqual(["rule:ready", "rule:page"]);

      const refused = yield* refusals(store, [
        removal(storedEntity(current, "plugin:echo")),
        change("rule", "ready", { ...rule, instruction: "Answer." }, rule),
      ]);
      expect(refused).toEqual([["rule:ready", "trigger.on"]]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live.each([
    { server: loaded, stream: "echo.pong", reason: "a misspelled stream of a loaded plugin" },
    { server: streamless, stream: "echo.ping", reason: "a loaded plugin without streams" },
    { server: withOwnStream, stream: "usine.rnu", reason: "a misspelled stream of the server" },
  ])("refuses a rule on $reason", ({ server, stream }) =>
    Effect.gen(function* () {
      const { open, write } = yield* storedEcho;
      const store = yield* open(server);
      const trigger = { on: stream, if: "true" };
      const refused = yield* refusals(store, [
        change("rule", "new", { ...rule, name: "new", trigger }),
      ]);
      expect(refused).toContainEqual(["rule:new", "trigger.on"]);

      yield* write("rule:ready", "trigger.on", jsonKey(stream));
      const read = yield* store.read;
      expect(quarantined(read).map(([, message]) => message)).toEqual([
        `Rule ready needs a registered item stream that accepts on and if alone. Check ${stream}.`,
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // One problem hid the others, so a repair took one start for each.
  it.live("names the problems of every entity when the stored configuration can't be read", () =>
    Effect.gen(function* () {
      const { open, write } = yield* storedEcho;
      const store = yield* open(loaded);
      const unreadable = yield* refusals(store, [
        change("plugin", "Bad name", { package: "usine-plugin-bad" }),
        change("plugin", "sms", { package: 5, secrets: { "bad id": "TOKEN" } }),
      ]);
      expect(unreadable).toEqual([
        ["plugin:Bad name", ""],
        ["plugin:sms", "package"],
        ["plugin:sms", "secrets.bad id"],
      ]);

      yield* write("settings:instance", "version", "99");
      yield* write("plugin:github", "poll_interval", '"often"');
      yield* write("plugin:github", "wrong", "true");
      yield* write("rule:ready", "trigger.on", '"BAD"');
      yield* write("rule:ready", "scope", '{"_tag":"Project","project":"app"}');
      const error = yield* store.read.pipe(Effect.flip);
      assert(Schema.is(ConfigurationInvalid)(error.cause));
      expect(
        error.cause.problems.map(({ file, details }) => [
          file,
          details?.map(({ path }) => path.join(".")),
        ]),
      ).toEqual([
        ["settings:instance", ["version"]],
        ["plugin:github", ["wrong"]],
        ["plugin:github", ["poll_interval"]],
        ["rule:ready", ["trigger.on"]],
      ]);
      // A rule whose project the configuration has names only its own problem.
      yield* write("rule:ready", "trigger.on", '"echo.pong"');
      const scoped = yield* store.read.pipe(Effect.flip);
      assert(Schema.is(ConfigurationInvalid)(scoped.cause));
      expect(
        scoped.cause.problems.filter(({ file }) => file === "rule:ready").map((at) => at.details),
      ).toEqual([[expect.objectContaining({ path: ["trigger", "on"] })]]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
