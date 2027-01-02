// @module-tag timing
import { NodeServices } from "@effect/platform-node";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { assert, describe, it } from "@effect/vitest";
import { ConfigurationEntityView, ConfigurationView, PluginsView } from "@usine/api/configuration";
import { InstanceDirectory } from "@usine/core/instance";
import { jsonKey } from "@usine/core/json-key";
import { Effect, FileSystem, Layer, Path, Schedule, Schema } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { SqlClient } from "effect/sql";
import { sqliteTempDirectory } from "../../../../tooling/test/sqlite.mts";
import { readDeclaredPlugins } from "../../src/plugins/plugins.ts";
import { storePath } from "../support/old-store.ts";
import { freePort } from "../support/port.ts";
import { run, runCli, spawnUp } from "../support/up.ts";
import { echoName, echoPackage } from "./echo.ts";
import { type FixtureOptions, linkServerPackages, writePlugin } from "./fixture.ts";

/** Runs `usine config` with `args`, and returns its output. */
const config = (directory: string, args: ReadonlyArray<string>, editor?: string) =>
  Effect.sync(() => {
    const result = run(directory, args, editor);
    assert.strictEqual(result.status, 0, result.stderr);
    return result.stdout;
  });

/** Runs `statement` on the stored configuration of the instance, which no process has open. */
const sqlite = <A, E>(
  directory: InstanceDirectory,
  statement: (sql: SqlClient.SqlClient) => Effect.Effect<A, E>,
) =>
  Effect.flatMap(SqlClient.SqlClient, statement).pipe(
    Effect.provide(SqliteClient.layer({ filename: storePath(directory) })),
  );

const loop = (stream: string) =>
  `---\ntrigger: { on: ${stream}, if: 'true' }\nagent: developer\n---\nWork.\n`;

/** Writes the configuration of an instance with echo in `folder`. */
const writeConfiguration = Effect.fnUntraced(function* (folder: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const loops = path.join(folder, "projects", "app", "loops");
  yield* fileSystem.makeDirectory(loops, { recursive: true });
  yield* fileSystem.makeDirectory(path.join(folder, "agents"), { recursive: true });
  yield* fileSystem.writeFileString(
    path.join(folder, "usine.yaml"),
    jsonKey({
      version: 2,
      repos: [{ name: "acme/app" }],
      projects: [{ id: "app", name: "App", repositories: ["acme/app"] }],
      plugins: { echo: { package: echoPackage, greeting: "hello" } },
      rules: [
        {
          name: "ready",
          scope: { _tag: "Instance" },
          trigger: { on: "echo.ping", if: "item.text == 'ready'" },
          instruction: "Answer the ping.",
        },
      ],
    }),
  );
  yield* fileSystem.writeFileString(
    path.join(folder, "agents", "developer.md"),
    "---\nharness: codex\nmodel: gpt-6.1-sol\noptions: { effort: high }\n---\nWork.\n",
  );
  yield* fileSystem.writeFileString(path.join(loops, "issues.md"), loop("github.issue"));
  yield* fileSystem.writeFileString(path.join(loops, "pings.md"), loop("echo.ping"));
});

/** Creates an instance with echo, a loop and a rule on `echo.ping`, and a GitHub loop. */
const echoInstance = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const folder = yield* fileSystem.makeTempDirectoryScoped({
    directory: sqliteTempDirectory(),
    prefix: "usine-start-",
  });
  const directory = InstanceDirectory.make(folder);
  const modules = path.join(directory, "plugins", "node_modules");
  linkServerPackages(modules);
  const installEcho = (options: FixtureOptions) =>
    Effect.sync(() => writePlugin(modules, echoPackage, { range: "*", ping: true, ...options }));
  yield* installEcho({});
  yield* fileSystem.writeFileString(
    path.join(directory, "plugins", "package.json"),
    jsonKey({
      private: true,
      dependencies: { [echoPackage]: "1.2.3" },
      usine: { plugins: { [echoPackage]: "echo" } },
    }),
  );
  yield* writeConfiguration(directory);
  yield* config(directory, ["log"]);
  return { directory, installEcho };
});

/** Starts the instance on `port` until the scope closes, and returns its client once it's ready. */
const started = Effect.fnUntraced(function* (directory: string, port: number) {
  const server = yield* spawnUp(directory, port);
  yield* Effect.addFinalizer(() => server.stop);
  const http = yield* HttpClient.HttpClient;
  const client = HttpClient.filterStatusOk(http);
  const origin = `http://127.0.0.1:${port}`;
  yield* client.get(`${origin}/api/ready`).pipe(
    Effect.timeout("2 seconds"),
    Effect.retry({ schedule: Schedule.spaced("200 millis"), times: 100 }),
    Effect.tapError(() => Effect.sync(() => assert.fail(server.output()))),
  );
  return { client, origin };
});

/** Starts the instance, waits until it's ready, and returns what it loaded once it has stopped. */
const loadedAtStart = Effect.fnUntraced(
  function* (directory: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const port = yield* freePort;
    const { client, origin } = yield* started(directory, port);
    const token = yield* fileSystem.readFileString(`${directory}/.usine/admin-token`);
    const read = <A>(route: string, schema: Schema.Codec<A, unknown>) =>
      HttpClientRequest.get(`${origin}${route}`).pipe(
        HttpClientRequest.bearerToken(token.trim()),
        client.execute,
        Effect.flatMap(HttpClientResponse.schemaBodyJson(schema)),
      );
    const configuration = yield* read("/api/views/configuration", ConfigurationView);
    const rule = yield* read("/api/configuration/entities/rule/ready", ConfigurationEntityView);
    const { plugins } = yield* read("/api/configuration/plugins", PluginsView);
    return {
      loops: configuration.loops.map(({ name }): string => name).sort(),
      quarantinedLoops: configuration.quarantinedLoops.map(({ name }) => name),
      rules: configuration.rules.map(({ name, paused, active, quarantine }) => ({
        name,
        paused,
        active,
        problem: quarantine?.message,
      })),
      ruleEntity: rule.quarantine?.message,
      echo: plugins
        .filter(({ name }) => name === "echo")
        .map(({ load, reason }) => ({ load, reason })),
    };
  },
  Effect.scoped,
  Effect.provide(FetchHttpClient.layer),
);

const unloadedRule = {
  name: "ready",
  paused: true,
  active: false,
  problem: "The plugin of echo.ping isn't loaded.",
};
const everythingLoaded: Effect.Success<ReturnType<typeof loadedAtStart>> = {
  loops: ["app/issues", "app/pings"],
  quarantinedLoops: [],
  rules: [{ ...unloadedRule, problem: undefined }],
  ruleEntity: undefined,
  echo: [{ load: "Loaded", reason: null }],
};

describe("usine up", { timeout: 120_000 }, () => {
  // The instance exited when a rule listened to a plugin that refused the contract.
  it.live("starts without a plugin that refuses the server, and loads its rule with it later", () =>
    Effect.gen(function* () {
      const { directory, installEcho } = yield* echoInstance;
      yield* installEcho({ range: "^99.0.0" });
      const without = yield* loadedAtStart(directory);
      assert.deepStrictEqual(without.loops, ["app/issues"]);
      assert.deepStrictEqual(without.quarantinedLoops, ["app/pings"]);
      assert.deepStrictEqual(without.rules, [unloadedRule]);
      assert.strictEqual(without.ruleEntity, unloadedRule.problem);

      yield* installEcho({});
      const loaded = yield* loadedAtStart(directory);
      assert.deepStrictEqual(loaded, everythingLoaded);
      const log = yield* config(directory, ["log"]);
      assert.strictEqual(log.match(/^\d+\t/gmu)?.length, 1, log);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // The instance exited when a new version of a plugin refused the stored entry.
  it.live(
    "starts with an entry that its plugin refuses, and loads the plugin once it's fixed",
    () =>
      Effect.gen(function* () {
        const { directory, installEcho } = yield* echoInstance;
        yield* installEcho({ settings: "greeting: Schema.Finite" });
        const refused = yield* loadedAtStart(directory);
        assert.deepStrictEqual(refused.rules, [unloadedRule]);
        assert.strictEqual(refused.echo[0]?.load, "Failed");
        assert.include(refused.echo[0]?.reason, "greeting");

        // The sed of macOS requires a suffix after -i.
        yield* config(directory, ["edit", "plugin", "echo"], "sed -i.bak s/hello/17/");
        const loaded = yield* loadedAtStart(directory);
        assert.deepStrictEqual(loaded, everythingLoaded);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // Without the exit, an upgrade whose github plugin refuses the entry would run without GitHub.
  it.live("doesn't start when a plugin of the server refuses its entry, and names the field", () =>
    Effect.gen(function* () {
      const { directory } = yield* echoInstance;
      yield* sqlite(
        directory,
        (sql) =>
          sql`INSERT INTO usine_configuration_entities ${sql.insert({
            key: "plugin:github",
            position: 99,
            value: jsonKey({
              key: { kind: "plugin", identifier: "github" },
              value: { poll_interval: "often" },
            }),
          })}`,
      );
      const port = yield* freePort;
      const result = runCli(directory, ["up", "--port", `${port}`, "--allow-volatile-instance"]);
      assert.strictEqual(result.status, 1);
      assert.include(result.stderr, "plugin:github (schema): poll_interval: ");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("usine config edit", { timeout: 120_000 }, () => {
  // A command that loses the names of the loaded plugins takes the rule as waiting for echo, and
  // saves a rule that never runs.
  it.live("refuses a rule on a stream that its loaded plugin no longer has", () =>
    Effect.gen(function* () {
      const { directory, installEcho } = yield* echoInstance;
      yield* installEcho({ ping: false });
      const result = run(directory, ["edit", "rule", "ready"], "sed -i.bak s/Answer/Handle/");
      assert.strictEqual(result.status, 1, result.stdout);
      assert.include(result.stderr, "trigger.on");
      const log = yield* config(directory, ["log"]);
      assert.strictEqual(log.match(/^\d+\t/gmu)?.length, 1, log);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("the commands of an instance whose plugin isn't loaded", { timeout: 120_000 }, () => {
  /** Returns the rows of `usine plugin list` that have the mark, by the name of their plugin. */
  const marked = (directory: string) => {
    const { status, stdout, stderr } = runCli(directory, ["plugin", "list"]);
    assert.strictEqual(status, 0, stderr);
    assert.match(stdout, /^echo .*$/mu);
    return [...stdout.matchAll(/^(\S+) .* not loaded$/gmu)].map(([, name]) => name);
  };

  // The export looked complete, and an instance created from the folder lacked the loop and the rule.
  it.live("names the loop and the rule that usine config export leaves out", () =>
    Effect.gen(function* () {
      const { directory, installEcho } = yield* echoInstance;
      const complete = yield* config(directory, ["export", "complete"]);
      assert.notInclude(complete, "Not exported");
      yield* installEcho({ range: "^99.0.0" });
      const partial = yield* config(directory, ["export", "partial"]);
      assert.match(
        partial,
        /^Exported revision 1 to .*\nNot exported: loop app\/pings, rule ready\.$/mu,
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("marks the plugin in usine plugin list, and names it in usine status", () =>
    Effect.gen(function* () {
      const { directory, installEcho } = yield* echoInstance;
      assert.deepStrictEqual(marked(directory), []);
      // The plugin is imported, and then refuses the stored greeting.
      yield* installEcho({ settings: "greeting: Schema.Number" });
      assert.deepStrictEqual(marked(directory), ["echo"]);
      yield* installEcho({ range: "^99.0.0" });
      assert.deepStrictEqual(marked(directory), ["echo"]);

      const port = yield* freePort;
      yield* started(directory, port);
      // The running server takes the repaired package only at its next start.
      yield* installEcho({});
      assert.deepStrictEqual(marked(directory), ["echo"]);
      const { stdout } = runCli(directory, ["status"]);
      assert.match(stdout, /^ {2}plugins {3}echo isn't loaded$/mu);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(NodeServices.layer, FetchHttpClient.layer))),
  );
});

/** Checks that `usine plugin remove echo` refuses with `message` and changes nothing. */
const assertRemovalRefused = Effect.fnUntraced(function* (
  directory: InstanceDirectory,
  message: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const state = Effect.all({
    files: fileSystem.readDirectory(`${directory}/plugins`, { recursive: true }),
    manifest: fileSystem.readFileString(`${directory}/plugins/package.json`),
    entries: readDeclaredPlugins(directory),
  });
  const before = yield* state;
  const result = runCli(directory, ["plugin", "remove", "echo"]);
  assert.strictEqual(result.status, 1);
  assert.include(result.stderr, `${message} Remove them or change their triggers first.`);
  const after = yield* state;
  assert.deepStrictEqual(after, before);
  assert.deepStrictEqual(after.entries, [
    { name: echoName, entry: { package: echoPackage, greeting: "hello" } },
  ]);
});

const removeEchoLoop = (directory: InstanceDirectory) =>
  sqlite(
    directory,
    (sql) => sql`DELETE FROM usine_configuration_entities WHERE key = 'loop:app/pings'`,
  );

describe("usine plugin remove", { timeout: 120_000 }, () => {
  // The removal went through while only a rule listened, and the next start exited.
  it.live.each([
    { listeners: "a rule", message: "Supervisor rules on echo: ready." },
    {
      listeners: "a loop and a rule",
      message: "Loops on echo: app/pings. Supervisor rules on echo: ready.",
    },
  ])("refuses while $listeners of the instance listens to the plugin", ({ listeners, message }) =>
    Effect.gen(function* () {
      const { directory } = yield* echoInstance;
      if (listeners === "a rule") yield* removeEchoLoop(directory);
      yield* assertRemovalRefused(directory, message);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // A removal that counts only paused or loaded rules takes the plugin from a resumed rule.
  it.live("refuses while a resumed rule waits for the plugin, which isn't loaded", () =>
    Effect.gen(function* () {
      const { directory, installEcho } = yield* echoInstance;
      yield* config(directory, ["edit", "rule", "ready"], "sed -i.bak s/true/false/");
      yield* removeEchoLoop(directory);
      yield* installEcho({ range: "^99.0.0" });
      const without = yield* loadedAtStart(directory);
      assert.deepStrictEqual(without.rules, [{ ...unloadedRule, paused: false }]);
      yield* assertRemovalRefused(directory, "Supervisor rules on echo: ready.");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
