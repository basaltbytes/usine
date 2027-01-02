// @module-tag timing
import { createRequire } from "node:module";
import { NodeServices } from "@effect/platform-node";
import { expect, layer } from "@effect/vitest";
import { CycleGeneration } from "@usine/core/cycle-budget";
import { LoopName } from "@usine/core/loop";
import { OperatorLogin } from "@usine/core/operator";
import { RepositoryName } from "@usine/core/repository";
import { pluginAdapters } from "@usine/orchestrator/plugins/adapters";
import type { PluginLoad } from "@usine/orchestrator/plugins/loaded";
import { hostServicePackages } from "@usine/orchestrator/runtime";
import type { Plugin } from "@usine/plugin";
import { SecretId } from "@usine/plugin/host";
import { OperationName, Operations } from "@usine/plugin/operation";
import { Preflight } from "@usine/plugin/preflight";
import { type Observation, Sources, type TriggerIntake } from "@usine/plugin/source";
import { testLayer } from "@usine/plugin/testing";
import { Context, DateTime, Effect, FileSystem, Layer, Option, Path, Queue, Schema } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { CONTRACT_PACKAGE, installedVersion, loadPlugins } from "../../src/plugins/loader.ts";

// The example plugin is a package outside the pnpm workspace. These tests install its sources in
// a temporary instance folder beside the server's copies of @usine/plugin and effect, as npm
// installs them in an instance, compile it there, and load it through the server's loader.

const example = new URL("../../../../examples/plugins/echo/", import.meta.url);
/** A file of the server, from which the loader resolves the shared packages. */
const server = new URL("../../src/plugins/plugins.ts", import.meta.url).href;

/** The folder of the package `name` that `require` resolves, without importing it. */
const packageFolder = Effect.fn("EchoTest.packageFolder")(function* (
  require: NodeJS.Require,
  name: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const folder of require.resolve.paths(name) ?? []) {
    const candidate = path.join(folder, name);
    if (yield* fs.exists(path.join(candidate, "package.json"))) return candidate;
  }
  return yield* Effect.die(new Error(`${name} doesn't resolve from the server`));
});

/** The entry of `echo` under `plugins`, as an operator writes it in `usine.yaml`. */
const entry = (settings: Schema.JsonObject): Schema.Json => ({
  package: "usine-plugin-echo",
  secrets: { webhook_secret: "ECHO_WEBHOOK_SECRET" },
  ...settings,
});

class EchoInstance extends Context.Service<
  EchoInstance,
  {
    /** What the TypeScript compiler printed while it built the plugin; empty without errors. */
    readonly compiler: string;
    /** Loads the plugin that the instance declares with `entry`. */
    readonly load: (entry: Schema.Json) => Effect.Effect<ReadonlyArray<PluginLoad>>;
  }
>()("@usine/server/test/plugins/echo.test/EchoInstance") {
  static readonly layer = Layer.effect(
    EchoInstance,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "usine-echo-" });
      const modules = path.join(directory, "node_modules");
      const serverRequire = createRequire(server);
      for (const name of [CONTRACT_PACKAGE, "effect"]) {
        const target = path.join(modules, name);
        yield* fs.makeDirectory(path.dirname(target), { recursive: true });
        const folder = yield* packageFolder(serverRequire, name);
        const real = yield* fs.realPath(folder);
        yield* fs.symlink(real, target);
      }
      const plugin = path.join(modules, "usine-plugin-echo");
      const source = yield* path.fromFileUrl(example);
      yield* fs.makeDirectory(plugin, { recursive: true });
      for (const file of ["package.json", "tsconfig.json"]) {
        yield* fs.copyFile(path.join(source, file), path.join(plugin, file));
      }
      yield* fs.copy(path.join(source, "src"), path.join(plugin, "src"));
      yield* fs.writeFileString(
        path.join(directory, "package.json"),
        // Like a scaffolded instance's, it has no name.
        '{ "private": true, "dependencies": { "usine-plugin-echo": "0.1.0" } }',
      );
      const typescript = yield* packageFolder(createRequire(import.meta.url), "typescript");
      const compiler = yield* spawner.string(
        ChildProcess.make(process.execPath, [path.join(typescript, "bin", "tsc"), "-p", plugin], {
          cwd: plugin,
        }),
        { includeStderr: true },
      );
      const contract = installedVersion(serverRequire, CONTRACT_PACKAGE);
      if (Option.isNone(contract)) return yield* Effect.die(new Error("No @usine/plugin version"));
      const load = (declared: Schema.Json) =>
        loadPlugins({
          directory,
          declared: [{ name: "echo", entry: declared }],
          bundled: [],
          server,
          contract: contract.value,
          adapters: pluginAdapters,
          hostServices: hostServicePackages,
        }).pipe(Effect.provide(NodeServices.layer));
      return { compiler, load };
    }),
  );
}

/** The settings of the echo plugin, which the test reads without importing its package. */
interface EchoSettings {
  readonly greeting: string;
}

const loadedEcho = Effect.gen(function* () {
  const instance = yield* EchoInstance;
  const [load] = yield* instance.load(entry({ greeting: "hi" }));
  if (load?._tag !== "Loaded") {
    const reason = load === undefined ? "no load" : `${load._tag}: ${load.reason}`;
    return yield* Effect.die(
      new Error(
        `The echo plugin isn't loaded (${reason}). If @usine/plugin changed its level, update the peer range on @usine/plugin in examples/plugins/echo/package.json.`,
      ),
    );
  }
  // SAFETY: the loader checked that the default export is the plugin named echo, which lists no
  // host service in uses, so its layer needs only the host services of its settings.
  const plugin = load.plugin as Plugin<EchoSettings>;
  return { load, plugin };
});

const unused = () => Effect.die("the echo source doesn't call this");

/** An intake that hands each observation to `observations`, and submits nothing. */
const recordingIntake = (observations: Queue.Queue<Observation>): TriggerIntake => ({
  generation: () => Effect.succeed(CycleGeneration.make(0)),
  observe: (observation) =>
    Queue.offer(observations, observation).pipe(
      Effect.as({ submissions: [], revokedRuns: 0, failures: [] }),
    ),
  gone: unused,
  previous: () => Effect.succeedNone,
  unsettled: unused,
  resets: unused(),
  acknowledge: unused,
  labelCatalog: unused,
  completed: unused,
  signal: unused,
});

const testHostOf = (plugin: Plugin<EchoSettings>, secrets: ReadonlyMap<SecretId, string>) =>
  Effect.map(Schema.decodeEffect(plugin.settings)({ greeting: "hi" }), (settings) =>
    testLayer(plugin, { settings, secrets }),
  ).pipe(Effect.orDie);

const webhookSecret = SecretId.make("webhook_secret");
const encoder = new TextEncoder();

layer(EchoInstance.layer.pipe(Layer.provide(NodeServices.layer)), { timeout: "60 seconds" })(
  "the echo example plugin",
  (it) => {
    it.effect("type-checks against @usine/plugin and loads from an instance's node_modules", () =>
      Effect.gen(function* () {
        expect((yield* EchoInstance).compiler).toBe("");
        const { load } = yield* loadedEcho;
        expect(load.origin).toEqual({
          name: "echo",
          bundled: false,
          package: "usine-plugin-echo",
          version: Option.some("0.1.0"),
        });
        expect(load.adapter).toEqual(Option.none());
      }),
    );

    it.effect("fails when a setting under plugins.echo doesn't decode, and names its path", () =>
      Effect.gen(function* () {
        const [load] = yield* (yield* EchoInstance).load(entry({ greeting: "" }));
        expect(load?._tag).toBe("Failed");
        expect(load?._tag === "Failed" ? load.reason : "").toContain("plugins.echo.greeting");
      }),
    );

    it.effect("observes one ping for each delivery and each call of echo.ping_now", () =>
      Effect.gen(function* () {
        const { plugin } = yield* loadedEcho;
        const host = yield* testHostOf(plugin, new Map([[webhookSecret, "secret"]]));
        yield* Effect.gen(function* () {
          const { source } = yield* Sources;
          if (Option.isNone(source)) return yield* Effect.die("The echo plugin has a source");
          const observations = yield* Queue.unbounded<Observation>();
          const stream = source.value.streams[0];
          if (stream === undefined) return yield* Effect.die("The echo source has a stream");
          const repository = RepositoryName.make("acme/api");
          yield* Effect.forkScoped(
            source.value.run({
              subscriptions: Effect.succeed({
                loops: [
                  {
                    name: LoopName.make("main/echo"),
                    stream,
                    settings: {},
                    label: [],
                    without: [],
                    repositories: [repository],
                    key: "echo",
                    backfill: false,
                    since: DateTime.makeUnsafe(0),
                  },
                ],
                repositories: [{ repository, labels: [] }],
              }),
              changed: Effect.never,
              intake: recordingIntake(observations),
            }),
          );
          const delivered = Option.getOrThrow(source.value.delivered);
          yield* delivered({
            headers: {},
            body: encoder.encode('{ "message": "hi there" }'),
            receivedAt: yield* DateTime.now,
          });
          const fromWebhook = yield* Queue.take(observations);
          expect(fromWebhook).toMatchObject({
            stream: "echo.ping",
            repository: Option.some(repository),
            payload: { ping: { greeting: "hi", message: "hi there", origin: "webhook" } },
          });

          const { handlers } = yield* Operations;
          const pingNow = OperationName.make("echo.ping_now");
          const outcome = yield* Option.getOrThrow(Option.fromUndefinedOr(handlers.get(pingNow)))
            .run({
              operation: pingNow,
              parameters: {},
              repository: Option.none(),
              caller: { login: OperatorLogin.make("octocat"), token: Option.none() },
            })
            .pipe(Effect.orDie);
          expect(outcome.code).toBe("echo.pinged");
          const fromOperation = yield* Queue.take(observations);
          expect(fromOperation.payload).toMatchObject({
            ping: { greeting: "hi", message: "Sent by octocat", origin: "operation" },
          });
          expect(fromOperation.fingerprint).not.toEqual(fromWebhook.fingerprint);

          const refused = yield* Effect.flip(
            delivered({
              headers: {},
              body: encoder.encode("not json"),
              receivedAt: yield* DateTime.now,
            }),
          );
          expect(refused._tag).toBe("DeliveryRefused");
        }).pipe(Effect.provide(host), Effect.scoped);
      }),
    );

    it.effect("fails its preflight while the webhook secret has no value", () =>
      Effect.gen(function* () {
        const { plugin } = yield* loadedEcho;
        const preflight = (secrets: ReadonlyMap<SecretId, string>) =>
          Effect.gen(function* () {
            const { check } = yield* Preflight;
            return yield* Option.getOrThrow(check);
          }).pipe(Effect.provide(testHostOf(plugin, secrets).pipe(Layer.unwrap)));
        const unset = yield* preflight(new Map());
        expect(unset).toEqual({
          _tag: "Failed",
          findings: [{ code: "echo.webhook_secret_unset", data: {} }],
        });
        const set = yield* preflight(new Map([[webhookSecret, "secret"]]));
        expect(set).toEqual({ _tag: "Passed" });
      }),
    );
  },
);
