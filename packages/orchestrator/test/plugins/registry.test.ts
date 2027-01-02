import { assert, describe, it } from "@effect/vitest";
import { catalog } from "@usine/api/messages";
import { InstancePath } from "@usine/config/file";
import { ConfigParser } from "@usine/config/parser";
import { PluginCatalog } from "@usine/config/plugin";
import { StreamCatalog } from "@usine/config/stream";
import { MarcbachmannCelLayer } from "@usine/expression/marcbachmann-cel";
import { gitHubPlugin } from "@usine/plugin-github";
import { MessageCode, MessageTemplate } from "@usine/core/message";
import { HostServiceName, OperationName, PluginName, StreamName } from "@usine/core/plugin";
import { SecretId } from "@usine/plugin/host";
import type { OperationDescriptor } from "@usine/plugin/operation";
import { Sources } from "@usine/plugin/source";
import { Effect, Layer, Option, Ref, Schema } from "effect";
import { LoadedPlugins, type PluginOrigin } from "../../src/plugins/loaded/loaded.ts";
import { admitPlugins, type AnyPlugin, PluginRegistry } from "../../src/plugins/registry.ts";
import { configurationPluginRegistry } from "../../src/runtime.ts";
import { bundledRegistry, loadedBundled } from "../support/registry.ts";
import { shippedPlugins } from "../support/shipped-plugins.ts";
import { pingStream, testPlugin, unreachableMessage } from "./support.ts";

const load = (plugins: ReadonlyArray<AnyPlugin>) =>
  Effect.provide(StreamCatalog, bundledRegistry(plugins));

/** Returns the first plugin that `admitPlugins` refuses, with the host service `echo` provided. */
const refusal = (plugins: ReadonlyArray<AnyPlugin>) =>
  Effect.map(admitPlugins(plugins, new Set(["echo"])), ({ refused: [first] }) => {
    assert(first !== undefined, "admitPlugins refuses a plugin");
    return { plugin: first.plugin.name, message: first.message };
  });

/** The origin of the bundled plugin `name`. */
const bundledOrigin = (name: string): PluginOrigin => ({
  name: PluginName.make(name),
  bundled: true,
  package: `@usine/plugin-${name}`,
  version: Option.none(),
});

/** Returns each problem of `usine.yaml` contents `lines` as its path and message. */
const problemsOf = (lines: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const parser = yield* ConfigParser;
    const parsed = yield* parser
      .parseUsineYaml(
        InstancePath.make("usine.yaml"),
        ["version: 1", "repos: []", ...lines].join("\n"),
      )
      .pipe(Effect.flip, Effect.option);
    return Option.match(parsed, {
      onNone: () => [],
      onSome: (error) => (error.details ?? []).map(({ path, message }) => [path, message]),
    });
  });

describe("PluginRegistry", () => {
  it.effect(
    "checks the entry of a bundled plugin that isn't loaded against what the loader read",
    () =>
      Effect.gen(function* () {
        const catalog = yield* PluginCatalog;
        assert.deepStrictEqual(
          [catalog.plugins.map(({ name }) => name), catalog.bundled],
          [["github"], ["github", "schedule"]],
        );
        // github failed on its entry after its import: its manifest checks the entry.
        const enabled = yield* problemsOf(["plugins:", "  github:", "    enabled: false"]);
        assert.deepStrictEqual(
          enabled.map(([path]) => path),
          [["plugins", "github", "enabled"]],
        );
        const packaged = yield* problemsOf([
          "plugins:",
          "  github:",
          "    package: usine-plugin-github",
        ]);
        assert.deepStrictEqual(packaged, [
          [
            ["plugins", "github", "package"],
            "The plugin github ships with the server, so its entry has no package",
          ],
        ]);
        // schedule was refused before its import: its entry is kept as written, without package.
        const kept = yield* problemsOf(["plugins:", "  schedule:", "    every: [not, checked]"]);
        assert.deepStrictEqual(kept, []);
        const scheduled = yield* problemsOf([
          "plugins:",
          "  schedule:",
          "    package: usine-plugin-schedule",
        ]);
        assert.deepStrictEqual(scheduled, [
          [
            ["plugins", "schedule", "package"],
            "The plugin schedule ships with the server, so its entry has no package",
          ],
        ]);
      }).pipe(
        Effect.provide(
          ConfigParser.layer.pipe(
            Layer.provideMerge(
              PluginRegistry.loaded.pipe(
                Layer.provide(
                  LoadedPlugins.layer([
                    {
                      _tag: "Failed",
                      origin: bundledOrigin("github"),
                      reason: "plugins.github.enabled: Unexpected key",
                      plugin: Option.some(gitHubPlugin),
                    },
                    {
                      _tag: "Refused",
                      origin: bundledOrigin("schedule"),
                      reason: "@usine/plugin-schedule isn't installed beside the server",
                    },
                  ]),
                ),
              ),
            ),
            Layer.provideMerge(MarcbachmannCelLayer),
          ),
        ),
      ),
  );

  // A rule on a loaded plugin without streams was saved as if the plugin could still add the stream.
  it.effect("waits for the stream of a plugin only while the plugin isn't loaded", () =>
    Effect.gen(function* () {
      const parser = yield* ConfigParser;
      const waits = (stream: string) =>
        Option.isSome(
          parser.unloadedStream(
            InstancePath.make("rule:ready"),
            { trigger: { on: stream } },
            new Set(["alpha", "github", "usine"]),
          ),
        );
      assert.deepStrictEqual(["alpha.ping", "github.issue", "usine.nope"].map(waits), [
        false,
        true,
        false,
      ]);
    }).pipe(
      Effect.provide(
        ConfigParser.layer.pipe(
          Layer.provide(
            PluginRegistry.loaded.pipe(
              Layer.provide(
                LoadedPlugins.layer([
                  {
                    _tag: "Loaded",
                    origin: bundledOrigin("alpha"),
                    plugin: { ...testPlugin("alpha"), streams: [] },
                    level: "0",
                    adapter: Option.none(),
                  },
                  {
                    _tag: "Failed",
                    origin: bundledOrigin("github"),
                    reason: "plugins.github.enabled: Unexpected key",
                    plugin: Option.some(gitHubPlugin),
                  },
                ]),
              ),
            ),
          ),
          Layer.provide(MarcbachmannCelLayer),
        ),
      ),
    ),
  );

  it.effect("builds the catalog of every plugin's streams", () =>
    Effect.gen(function* () {
      const catalog = yield* load([testPlugin("alpha"), testPlugin("beta")]);
      assert.deepStrictEqual(
        catalog.streams.map(({ name }) => name),
        ["alpha.ping", "beta.ping", "usine.run", "usine.need"],
      );
      assert.strictEqual(
        Option.getOrUndefined(catalog.get(StreamName.make("beta.ping")))?.owner,
        "beta",
      );
    }),
  );

  it.effect("refuses two plugins with the same name", () =>
    Effect.gen(function* () {
      const refused = yield* refusal([testPlugin("alpha"), testPlugin("alpha")]);
      assert.deepStrictEqual(refused, { plugin: "alpha", message: "Two plugins are named alpha" });
    }),
  );

  it.effect("refuses a plugin named usine, or another namespace of the core's codes", () =>
    Effect.gen(function* () {
      for (const name of ["usine", "run"]) {
        const refused = yield* refusal([testPlugin(name)]);
        assert.strictEqual(refused.plugin, name);
        assert.match(refused.message, /is reserved for the core/u);
      }
    }),
  );

  it.effect("refuses a plugin that lists a host service the server doesn't provide", () =>
    Effect.gen(function* () {
      const refused = yield* refusal([
        testPlugin("alpha", {
          uses: [HostServiceName.make("echo"), HostServiceName.make("pager")],
        }),
      ]);
      assert.strictEqual(
        refused.message,
        "alpha lists the host service pager in uses, which the server doesn't provide",
      );
    }),
  );

  it.effect(
    "refuses a catalog entry whose template names a value outside its data, and builds no layer",
    () =>
      Effect.gen(function* () {
        const built = yield* Ref.make(false);
        const layer = Layer.effect(
          Sources,
          Ref.set(built, true).pipe(Effect.as({ source: Option.none() })),
        );
        const refused = yield* refusal([
          testPlugin("alpha", {
            messages: [
              {
                code: MessageCode.make("alpha.unreachable"),
                data: Schema.Struct({ host: Schema.String }),
                title: Option.some(MessageTemplate.make("{host} is unreachable")),
                template: MessageTemplate.make("usine couldn't reach {host} on {port}."),
              },
            ],
            layer,
          }),
        ]);
        assert.match(refused.message, /names `port`, which its data doesn't declare/u);
        const wasBuilt = yield* Ref.get(built);
        assert.isFalse(wasBuilt);
      }),
  );

  it.effect("refuses a contributed name outside the plugin's own", () =>
    Effect.gen(function* () {
      const stream = yield* refusal([testPlugin("alpha", { streams: [pingStream("beta.ping")] })]);
      assert.strictEqual(stream.message, "The stream beta.ping of alpha doesn't start with alpha.");
      const code = yield* refusal([
        testPlugin("alpha", {
          messages: [{ ...(testPlugin("beta").messages[0] ?? assert.fail("no entry")) }],
        }),
      ]);
      assert.strictEqual(
        code.message,
        "The message code beta.unreachable of alpha doesn't start with alpha.",
      );
    }),
  );

  it.effect("refuses two catalog entries with the same code", () =>
    Effect.gen(function* () {
      const refused = yield* refusal([
        testPlugin("alpha", {
          messages: [
            unreachableMessage("alpha.unreachable"),
            unreachableMessage("alpha.unreachable"),
          ],
        }),
      ]);
      assert.deepStrictEqual(refused, {
        plugin: "alpha",
        message: "Two catalog entries of alpha have the code alpha.unreachable",
      });
    }),
  );

  it.effect("lets only the schedule plugin take the bare schedule stream", () =>
    Effect.gen(function* () {
      const catalog = yield* load([testPlugin("schedule", { streams: [pingStream("schedule")] })]);
      assert.deepStrictEqual(
        catalog.streams.map(({ name }) => name),
        ["schedule", "usine.run", "usine.need"],
      );
      const refused = yield* refusal([testPlugin("alpha", { streams: [pingStream("schedule")] })]);
      assert.strictEqual(refused.message, "The stream schedule of alpha doesn't start with alpha.");
    }),
  );

  it.effect("refuses a descriptor that two plugins declare", () =>
    Effect.gen(function* () {
      const refused = yield* refusal([
        testPlugin("schedule", { streams: [pingStream("schedule")] }),
        testPlugin("schedule-copy", {
          streams: [pingStream("schedule-copy.ping"), pingStream("schedule-copy.ping")],
        }),
      ]);
      assert.match(refused.message, /two descriptors declare it/u);
    }),
  );

  it.effect("refuses check without pullRequest, and settings that take a core trigger key", () =>
    Effect.gen(function* () {
      const check = yield* refusal([
        testPlugin("alpha", { streams: [{ ...pingStream("alpha.ping"), loopKeys: ["check"] }] }),
      ]);
      assert.match(check.message, /lists the loop key check/u);
      const settings = yield* refusal([
        testPlugin("alpha", {
          streams: [
            { ...pingStream("alpha.ping"), settings: Schema.Struct({ if: Schema.String }) },
          ],
        }),
      ]);
      assert.strictEqual(
        settings.message,
        "The settings of alpha.ping declare if, which the core's trigger keys take",
      );
    }),
  );

  it.effect("refuses a manifest that doesn't encode", () =>
    Effect.gen(function* () {
      const withFunction = Object.assign(pingStream("alpha.ping"), { describe: () => "ping" });
      const refused = yield* refusal([testPlugin("alpha", { streams: [withFunction] })]);
      assert.strictEqual(refused.plugin, "alpha");
      assert.match(refused.message, /describe/u);
    }),
  );
});

/** An operation of a test plugin, labelled by `label`. */
const operation = (
  name: string,
  label = "alpha.unreachable",
  scope: "instance" | "repository" | "target" = "instance",
): OperationDescriptor => ({
  name: OperationName.make(name),
  label: MessageCode.make(label),
  parameters: Schema.Struct({ host: Schema.String }),
  permission: "operate",
  scope,
  confirm: false,
});

describe("PluginRegistry operations and webhooks", () => {
  it.effect("refuses an operation whose label isn't in the catalog, and builds no layer", () =>
    Effect.gen(function* () {
      const built = yield* Ref.make(false);
      const refused = yield* refusal([
        testPlugin("alpha", {
          operations: [operation("alpha.recheck", "alpha.recheck_label")],
          layer: Layer.effect(
            Sources,
            Ref.set(built, true).pipe(Effect.as({ source: Option.none() })),
          ),
        }),
      ]);
      assert.strictEqual(
        refused.message,
        "The label of the operation alpha.recheck names alpha.recheck_label, which isn't in the plugin's catalog",
      );
      const wasBuilt = yield* Ref.get(built);
      assert.isFalse(wasBuilt);
    }),
  );

  it.effect(
    "refuses an operation under usine, another plugin's, twice, or with the scope target",
    () =>
      Effect.gen(function* () {
        const messages = yield* Effect.forEach(
          [
            [operation("usine.recheck")],
            [operation("beta.recheck")],
            [operation("alpha.recheck"), operation("alpha.recheck")],
            [operation("alpha.recheck", "alpha.unreachable", "target")],
          ],
          (operations) =>
            refusal([testPlugin("alpha", { operations })]).pipe(
              Effect.map(({ message }) => message),
            ),
        );
        assert.deepStrictEqual(messages, [
          "The operation usine.recheck of alpha doesn't start with alpha.",
          "The operation beta.recheck of alpha doesn't start with alpha.",
          "Two operations of alpha are named alpha.recheck",
          "The operation alpha.recheck has the scope target, which only the core's operations can",
        ]);
      }),
  );

  it.effect("refuses a webhook verified with a secret that the plugin doesn't declare", () =>
    Effect.gen(function* () {
      const refused = yield* refusal([
        testPlugin("alpha", {
          webhook: Option.some({
            signature: { scheme: "bearer", secret: SecretId.make("token") },
            maxBody: 1024,
          }),
        }),
      ]);
      assert.strictEqual(
        refused.message,
        "The webhook of alpha is verified with the secret token, which the plugin doesn't declare",
      );
    }),
  );
});

describe("The bundled plugins", () => {
  it.effect("pass every check of the registry", () =>
    Effect.gen(function* () {
      const catalog = yield* StreamCatalog;
      assert.deepStrictEqual(
        catalog.streams.map(({ name }) => name),
        ["github.issue", "github.pr", "schedule", "usine.run", "usine.need"],
      );
    }).pipe(
      Effect.provide(
        configurationPluginRegistry.pipe(Layer.provide(loadedBundled(shippedPlugins))),
      ),
    ),
  );

  it.effect("have names that start no code of the core's catalog", () =>
    Effect.gen(function* () {
      const registry = yield* PluginRegistry;
      const names = registry.plugins.map(({ name }) => name);
      assert.deepStrictEqual(names, ["github", "schedule"]);
      for (const code of Object.keys(catalog)) {
        const namespace = code.slice(0, code.indexOf("."));
        assert.notInclude(names, namespace, `${code} starts with a bundled plugin's name`);
      }
    }).pipe(Effect.provide(bundledRegistry(shippedPlugins))),
  );
});
