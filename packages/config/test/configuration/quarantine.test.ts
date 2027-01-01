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
import { PluginName, StreamName } from "@usine/core/plugin";
import { MarcbachmannCelLayer } from "@usine/expression/marcbachmann-cel";
import type { StreamDescriptor } from "@usine/plugin/stream";
import { Context, Effect, FileSystem, Layer, Option, Schema } from "effect";
import { sqliteTempDirectory } from "../../../../tooling/test/sqlite.mts";
import {
  type Configuration,
  ConfigurationChange,
  ConfigurationEntityId,
  ConfigurationEntityKey,
  type ConfigurationEntityKind,
  ConfigurationStore,
  storedEntities,
} from "../../src/configuration/store.ts";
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

/** The manifest of echo whose `greeting` has the schema `greeting`. */
const echo = (greeting: Schema.Codec<string | number>): KnownPlugin => ({
  name: echoName,
  bundled: false,
  settings: Schema.Struct({ greeting }),
  secrets: [],
});

interface Server {
  /** The streams of the plugins that are loaded. */
  readonly streams: ReadonlyArray<StreamDescriptor>;
  /** The manifests that the server imported beside the bundled ones. */
  readonly plugins: ReadonlyArray<KnownPlugin>;
}

const loaded: Server = {
  streams: [...testStreams, ping("text")],
  plugins: [echo(Schema.String)],
};
/** A server that can't import echo. */
const unloaded: Server = { streams: testStreams, plugins: [] };
/** A server whose echo refuses its stored entry. */
const refusing: Server = { streams: testStreams, plugins: [echo(Schema.Finite)] };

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
const quarantined = (configuration: Configuration) =>
  instanceOf(configuration).quarantinedRules.map(({ entity, error }) => [
    entity.key.key,
    error.message,
  ]);

/** Stores a configuration with echo's entry and a paused rule, and returns how to open its store. */
const storedEcho = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* fs.makeTempDirectoryScoped({ directory: sqliteTempDirectory() });
  const sqlite = SqliteClient.layer({ filename: `${directory}/configuration.sqlite` });
  const open = ({ streams, plugins }: Server) =>
    Layer.build(
      sqliteConfigurationLayer.pipe(
        Layer.provide(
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
                }),
              ),
            ),
          ),
        ),
        Layer.provide(sqlite),
      ),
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
  return { open };
});

/** Returns the files of the problems that refuse a save of `changes`. */
const refusedFiles = (
  store: ConfigurationStore["Service"],
  changes: ReadonlyArray<ConfigurationChange>,
) =>
  Effect.gen(function* () {
    const { number } = yield* store.read;
    const error = yield* store.commit({ expected: number, changes, ...metadata }).pipe(Effect.flip);
    assert(error._tag === "ConfigurationInvalid");
    return error.problems.map(({ file }) => file);
  });

const label = (name: string) => change("label", `app/${name}`, { name });

describe("a stored configuration that a plugin no longer accepts", () => {
  it.live("keeps a rule as written until its plugin loads again, without a revision", () =>
    Effect.gen(function* () {
      const { open } = yield* storedEcho;
      const without = yield* (yield* open(unloaded)).read;
      expect(instanceOf(without).config.rules).toEqual([]);
      expect(quarantined(without)).toEqual([
        ["rule:ready", "The plugin of echo.ping isn't loaded."],
      ]);
      expect(
        storedEntities(instanceOf(without)).find(({ key }) => key.kind === "rule")?.value,
      ).toEqual(rule);

      const restored = yield* (yield* open(loaded)).read;
      expect(restored.number).toBe(1);
      expect(quarantined(restored)).toEqual([]);
      expect(instanceOf(restored).config.rules.map(({ name, paused }) => [name, paused])).toEqual([
        ["ready", true],
      ]);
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
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("reads an entry that its plugin refuses, unless the plugin ships with the server", () =>
    Effect.gen(function* () {
      const { open } = yield* storedEcho;
      const read = yield* (yield* open(refusing)).read;
      expect(instanceOf(read).config.plugins[echoName]?.settings).toEqual({ greeting: "hello" });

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
        changes: [label("ready")],
        ...metadata,
      });
      expect(saved.changes.map(({ key }) => key.key)).toEqual(["label:app/ready"]);

      const on = (stream: string) => ({ ...rule, trigger: { on: stream, if: "true" } });
      for (const { changes, file } of [
        { changes: [change("rule", "ready", on("ecoh.ping"), rule)], file: "rule:ready" },
        {
          changes: [change("plugin", "echo", { ...entry, greeting: "hi" }, entry)],
          file: "plugin:echo",
        },
        {
          // A new rule starts paused, also while its plugin isn't loaded.
          changes: [change("rule", "new", { ...on("echo.ping"), name: "new", paused: false })],
          file: "rule:new",
        },
        {
          changes: [change("rule", "new", { ...on("echo.ping"), name: "other" })],
          file: "rule:new",
        },
      ]) {
        const files = yield* refusedFiles(store, changes);
        expect(files).toEqual([file]);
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
      const project = storedEntities(instanceOf(current)).find(({ key }) => key.kind === "project");
      assert(project !== undefined);
      const removal = ConfigurationChange.make({
        key: project.key,
        before: Option.some(project.value),
        after: Option.none(),
      });
      const files = yield* refusedFiles(store, [removal]);
      expect(files).toEqual(["rule:ready"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
