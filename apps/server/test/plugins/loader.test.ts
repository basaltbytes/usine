// @module-tag timing
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  // The fixture packages are written synchronously before the loader reads them.
  // @effect-diagnostics-next-line nodeBuiltinImport:off
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
// Synchronous Node path callbacks retain the host platform's path semantics.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { dirname, join } from "node:path";
import { afterEach, assert, beforeEach, describe, it } from "@effect/vitest";
import { type AnyPlugin } from "@usine/orchestrator/plugins/registry";
import type { PluginAdapter } from "@usine/orchestrator/plugins/adapters";
import { LoadedPlugins, type PluginLoad, reportLoads } from "@usine/orchestrator/plugins/loaded";
import { SourceFailures } from "@usine/orchestrator/plugins/source-failures";
import { hostServicePackages } from "@usine/orchestrator/runtime";
import { jsonKey } from "@usine/core/json-key";
import { Effect, Fiber, Layer, Option, Schema } from "effect";
import { TestClock } from "effect/testing";
import { type DeclaredPlugin, loadPlugins } from "../../src/plugins/loader.ts";
import { bundledPluginPackages } from "../../src/plugins/plugins.ts";

/** A file of the server, from which the bundled plugins and the shared packages resolve. */
const server = new URL("../../src/plugins/plugins.ts", import.meta.url).href;
const serverRequire = createRequire(server);

/** The real folder of the package `name` as the server resolves it. */
const serverPackage = (name: string) =>
  realpathSync(
    (serverRequire.resolve.paths(name) ?? [])
      .map((folder) => join(folder, name))
      .find((folder) => existsSync(join(folder, "package.json"))) ?? name,
  );

const contract = "0.1.0";

let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "usine-loader-"));
  // The instance resolves the packages that it shares with the server to the server's own copy.
  for (const name of ["effect", "@usine/plugin"]) {
    const link = join(directory, "node_modules", name);
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(serverPackage(name), link);
  }
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

interface FixtureOptions {
  /** The plugin's name in its manifest. */
  readonly name?: string;
  /** The range on `@usine/plugin` that the package declares as a peer. */
  readonly range?: string;
  /** More fields of the package's `package.json`. */
  readonly manifest?: Schema.JsonObject;
  /** The fields of the settings schema, as JavaScript. */
  readonly settings?: string;
  /** The `uses` of the manifest, as JavaScript. */
  readonly uses?: string;
  /** JavaScript that runs when the package is imported, before its default export. */
  readonly prelude?: string;
  /** The fields of the manifest to leave out of the default export. */
  readonly without?: ReadonlyArray<string>;
}

/** Writes the plugin package `name` into the instance's `node_modules`, and lists it. */
const fixture = (packageName: string, options: FixtureOptions = {}) => {
  const folder = join(directory, "node_modules", packageName);
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    join(folder, "package.json"),
    jsonKey({
      name: packageName,
      version: "1.2.3",
      type: "module",
      main: "index.js",
      peerDependencies: { "@usine/plugin": options.range ?? `^${contract}`, effect: "^4.1.0" },
      ...options.manifest,
    }),
  );
  writeFileSync(
    join(folder, "index.js"),
    `import { definePlugin } from "@usine/plugin";
import { Operations } from "@usine/plugin/operation";
import { Sources } from "@usine/plugin/source";
import { Layer, Option, Schema } from "effect";
${options.prelude ?? ""}
const manifest = {
  name: ${jsonKey(options.name ?? "echo")},
  settings: Schema.Struct({ ${options.settings ?? "greeting: Schema.optionalKey(Schema.String)"} }),
  secrets: [],
  egress: [],
  uses: ${options.uses ?? "[]"},
  streams: [],
  factoryEvents: [],
  messages: [],
  webhook: Option.none(),
  operations: [],
  checkSettings: Option.none(),
  layer: Layer.merge(Sources.none, Operations.none),
};
for (const field of ${jsonKey(options.without ?? [])}) delete manifest[field];
export default definePlugin(manifest);
`,
  );
  return folder;
};

/** Writes a copy of the package `name` into the plugin package at `folder`, beside the server's. */
const ownCopy = (folder: string, name: string) => {
  const own = join(folder, "node_modules", name);
  mkdirSync(own, { recursive: true });
  writeFileSync(join(own, "package.json"), jsonKey({ name, version: "0.0.1" }));
};

/** Writes the instance's `package.json`, which lists `packages` as its dependencies. */
const instancePackage = (packages: ReadonlyArray<string>) =>
  writeFileSync(
    join(directory, "package.json"),
    jsonKey({
      name: "instance",
      private: true,
      dependencies: Object.fromEntries(packages.map((name) => [name, "1.2.3"])),
    }),
  );

const load = (
  declared: ReadonlyArray<DeclaredPlugin>,
  options: { readonly contract?: string; readonly adapters?: ReadonlyArray<PluginAdapter> } = {},
) =>
  loadPlugins({
    directory,
    declared,
    bundled: [],
    server,
    contract: options.contract ?? contract,
    adapters: options.adapters ?? [],
    hostServices: hostServicePackages,
  });

/** The outcome of each load, with the reason of a plugin that isn't loaded. */
const outcomes = (loads: ReadonlyArray<PluginLoad>) =>
  loads.map((load) => [load.origin.name, load._tag, load._tag === "Loaded" ? "" : load.reason]);

const echo = (entry: Schema.JsonObject = {}): DeclaredPlugin => ({
  name: "echo",
  entry: { package: "usine-plugin-echo", ...entry },
});

describe("The plugin loader", () => {
  it.effect("loads the bundled plugins through the same loader, with no plugins key", () =>
    Effect.gen(function* () {
      instancePackage([]);
      const loads = yield* loadPlugins({
        directory,
        declared: [],
        bundled: bundledPluginPackages,
        server,
        contract,
        adapters: [],
        hostServices: hostServicePackages,
      });
      assert.deepStrictEqual(
        loads.map((load) => [load.origin.name, load._tag, load.origin.bundled]),
        [
          ["github", "Loaded", true],
          ["schedule", "Loaded", true],
          ["webhook", "Loaded", true],
        ],
      );
    }),
  );

  it.effect("loads a declared plugin from the instance's node_modules", () =>
    Effect.gen(function* () {
      fixture("usine-plugin-echo");
      instancePackage(["usine-plugin-echo"]);
      const loads = yield* load([echo({ greeting: "hello" })]);
      assert.deepStrictEqual(outcomes(loads), [["echo", "Loaded", ""]]);
      const [loaded] = loads;
      assert(loaded?._tag === "Loaded");
      assert.deepStrictEqual(loaded.origin.version, Option.some("1.2.3"));
      assert.deepStrictEqual(loaded.adapter, Option.none());
    }),
  );

  it.effect("fails a plugin that throws on import, and loads the others", () =>
    Effect.gen(function* () {
      fixture("usine-plugin-echo");
      fixture("usine-plugin-broken", { name: "broken", prelude: 'throw new Error("boom");' });
      instancePackage(["usine-plugin-echo", "usine-plugin-broken"]);
      const loads = yield* load([
        echo(),
        { name: "broken", entry: { package: "usine-plugin-broken" } },
      ]);
      assert.deepStrictEqual(
        loads.map((loaded) => [loaded.origin.name, loaded._tag]),
        [
          ["echo", "Loaded"],
          ["broken", "Failed"],
        ],
      );
      assert.include(outcomes(loads)[1]?.[2], "boom");
    }),
  );

  it.effect(
    "fails a plugin whose default export lacks fields of a manifest, and loads the others",
    () =>
      Effect.gen(function* () {
        fixture("usine-plugin-echo");
        fixture("usine-plugin-partial", {
          name: "partial",
          without: ["uses", "secrets", "messages", "operations"],
        });
        instancePackage(["usine-plugin-echo", "usine-plugin-partial"]);
        const loads = yield* load([
          { name: "partial", entry: { package: "usine-plugin-partial" } },
          echo(),
        ]);
        assert.deepStrictEqual(outcomes(loads), [
          [
            "partial",
            "Failed",
            "its default export isn't a plugin: it lacks a valid secrets, uses, messages, operations",
          ],
          ["echo", "Loaded", ""],
        ]);
      }),
  );

  it.effect("skips a key under plugins that isn't a plugin name, and loads the others", () =>
    Effect.gen(function* () {
      fixture("usine-plugin-echo");
      instancePackage(["usine-plugin-echo"]);
      const loads = yield* load([
        { name: "my_plugin", entry: { package: "usine-plugin-echo" } },
        { name: "Sentry", entry: { package: "usine-plugin-echo" } },
        echo(),
      ]);
      assert.deepStrictEqual(outcomes(loads), [["echo", "Loaded", ""]]);
    }),
  );

  it.effect(
    "fails a plugin whose import doesn't settle within 30 seconds, and loads the others",
    () =>
      Effect.gen(function* () {
        const marker = join(directory, "importing");
        fixture("usine-plugin-echo");
        fixture("usine-plugin-stuck", {
          name: "stuck",
          prelude: `import { writeFileSync } from "node:fs"; writeFileSync(${jsonKey(marker)}, "");
await new Promise(() => {});`,
        });
        instancePackage(["usine-plugin-echo", "usine-plugin-stuck"]);
        const fiber = yield* load([
          { name: "stuck", entry: { package: "usine-plugin-stuck" } },
          echo(),
        ]).pipe(Effect.forkChild);
        // Imports read files in real time. The timeout of `stuck` runs once its code does.
        yield* TestClock.withLive(Effect.sleep("10 millis")).pipe(
          Effect.repeat({ until: () => existsSync(marker) || fiber.pollUnsafe() !== undefined }),
        );
        yield* TestClock.adjust("29 seconds");
        assert.isUndefined(fiber.pollUnsafe());
        // The clock stops here, so the timeout of `echo` can't pass while its import runs.
        yield* TestClock.adjust("1 second");
        const loads = yield* Fiber.join(fiber);
        assert.deepStrictEqual(outcomes(loads), [
          ["stuck", "Failed", "its import didn't settle within 30 seconds"],
          ["echo", "Loaded", ""],
        ]);
      }),
  );

  // Each plugin would load without the check: the GitHub one names the host service that it uses.
  const shared: ReadonlyArray<readonly [string, FixtureOptions]> = [
    ["effect", {}],
    ["@usine/plugin", {}],
    [
      "@usine/github",
      { uses: '["github"]', manifest: { dependencies: { "@usine/github": "1.0.0" } } },
    ],
  ];
  for (const [name, options] of shared) {
    it.effect(`refuses a plugin that would load a second copy of ${name}`, () =>
      Effect.gen(function* () {
        ownCopy(fixture("usine-plugin-echo", options), name);
        instancePackage(["usine-plugin-echo"]);
        const loads = yield* load([echo()]);
        assert.strictEqual(loads[0]?._tag, "Refused");
        assert.include(outcomes(loads)[0]?.[2], `second copy of ${name} from `);
      }),
    );
  }

  it.effect("loads an ESM-only plugin whose exports map only the import condition", () =>
    Effect.gen(function* () {
      fixture("usine-plugin-echo", { manifest: { exports: { ".": { import: "./index.js" } } } });
      instancePackage(["usine-plugin-echo"]);
      const loads = yield* load([echo()]);
      assert.deepStrictEqual(outcomes(loads), [["echo", "Loaded", ""]]);
    }),
  );

  it.effect("refuses a package that declares no range on @usine/plugin, before its code runs", () =>
    Effect.gen(function* () {
      const marker = join(directory, "imported");
      fixture("usine-plugin-echo", {
        manifest: { peerDependencies: { effect: "^4.1.0" } },
        prelude: `import { writeFileSync } from "node:fs"; writeFileSync(${jsonKey(marker)}, "");`,
      });
      instancePackage(["usine-plugin-echo"]);
      const loads = yield* load([echo()]);
      assert.deepStrictEqual(outcomes(loads), [
        ["echo", "Refused", "its package.json declares no peer range on @usine/plugin"],
      ]);
      assert.isFalse(existsSync(marker));
    }),
  );

  it.effect("fails a plugin whose manifest name differs from its entry's name", () =>
    Effect.gen(function* () {
      fixture("usine-plugin-echo", { name: "other" });
      instancePackage(["usine-plugin-echo"]);
      const loads = yield* load([echo()]);
      assert.deepStrictEqual(outcomes(loads), [
        ["echo", "Failed", "its manifest is named other, and its entry under plugins is echo"],
      ]);
    }),
  );

  it.effect("doesn't load a package that the instance's package.json doesn't list", () =>
    Effect.gen(function* () {
      const marker = join(directory, "imported");
      fixture("usine-plugin-echo", {
        prelude: `import { writeFileSync } from "node:fs"; writeFileSync(${jsonKey(marker)}, "");`,
      });
      instancePackage([]);
      const loads = yield* load([echo()]);
      assert.deepStrictEqual(outcomes(loads), [
        [
          "echo",
          "Refused",
          "usine-plugin-echo isn't installed; run usine plugin add usine-plugin-echo",
        ],
      ]);
      assert.isFalse(existsSync(marker));
    }),
  );

  // npm has another package at the name of a plugin that comes from a Git repository.
  it.effect("names the repository of a missing plugin that was added from Git", () =>
    Effect.gen(function* () {
      const plugins = join(directory, "plugins");
      mkdirSync(plugins);
      writeFileSync(
        join(plugins, "package.json"),
        jsonKey({ dependencies: { "usine-plugin-echo": "github:acme/echo#v1.0.0" } }),
      );
      const loads = yield* load([echo()]);
      assert.include(outcomes(loads)[0]?.[2], "; run usine plugin add github:acme/echo#v1.0.0");
    }),
  );

  it.effect("loads the plugin of the plugins folder before the one of the instance", () =>
    Effect.gen(function* () {
      const moved = fixture("usine-plugin-echo", { manifest: { version: "2.0.0" } });
      const plugins = join(directory, "plugins");
      mkdirSync(plugins);
      cpSync(join(directory, "node_modules"), join(plugins, "node_modules"), {
        recursive: true,
        verbatimSymlinks: true,
      });
      writeFileSync(
        join(plugins, "package.json"),
        jsonKey({ dependencies: { "usine-plugin-echo": "2.0.0" } }),
      );
      rmSync(moved, { recursive: true });
      fixture("usine-plugin-echo");
      instancePackage(["usine-plugin-echo"]);
      const [loaded] = yield* load([echo()]);
      assert.strictEqual(loaded?._tag, "Loaded");
      assert.deepStrictEqual(loaded?.origin.version, Option.some("2.0.0"));
    }),
  );

  it.effect("doesn't load a plugin whose settings schema declares secrets", () =>
    Effect.gen(function* () {
      fixture("usine-plugin-echo", { settings: "secrets: Schema.optionalKey(Schema.String)" });
      instancePackage(["usine-plugin-echo"]);
      const loads = yield* load([echo()]);
      assert.notStrictEqual(loads[0]?._tag, "Loaded");
      assert.include(outcomes(loads)[0]?.[2], "secrets");
    }),
  );

  it.effect("fails a plugin whose package.json and uses disagree about @usine/github", () =>
    Effect.gen(function* () {
      fixture("usine-plugin-echo", {
        manifest: { dependencies: { "@usine/github": "1.0.0" } },
      });
      fixture("usine-plugin-lister", { name: "lister", uses: '["github"]' });
      instancePackage(["usine-plugin-echo", "usine-plugin-lister"]);
      const loads = yield* load([
        echo(),
        { name: "lister", entry: { package: "usine-plugin-lister" } },
      ]);
      assert.deepStrictEqual(outcomes(loads), [
        [
          "echo",
          "Failed",
          "its package.json names @usine/github, and its manifest doesn't list github in uses",
        ],
        [
          "lister",
          "Failed",
          "it lists github in uses, and its package.json doesn't name @usine/github",
        ],
      ]);
    }),
  );

  it.effect("fails a declared plugin whose entry has an invalid setting, at its path", () =>
    Effect.gen(function* () {
      fixture("usine-plugin-echo");
      instancePackage(["usine-plugin-echo"]);
      const loads = yield* load([echo({ greeting: 7 })]);
      assert.strictEqual(loads[0]?._tag, "Failed");
      assert.include(outcomes(loads)[0]?.[2], "plugins.echo.greeting");
    }),
  );

  it.effect("refuses an out-of-level plugin before any of its code runs", () =>
    Effect.gen(function* () {
      const marker = join(directory, "imported");
      fixture("usine-plugin-echo", {
        range: "^0.9.0",
        prelude: `import { writeFileSync } from "node:fs"; writeFileSync(${jsonKey(marker)}, "");`,
      });
      instancePackage(["usine-plugin-echo"]);
      const loads = yield* load([echo()]);
      assert.deepStrictEqual(outcomes(loads), [
        [
          "echo",
          "Refused",
          "it accepts @usine/plugin ^0.9.0, and this server serves 0.1.0 (contract 0.1)",
        ],
      ]);
      assert.isFalse(existsSync(marker));
    }),
  );

  it.effect("loads a plugin of the previous level through its adapter, with a need", () =>
    Effect.gen(function* () {
      fixture("usine-plugin-echo", { range: "^1.0.0" });
      fixture("usine-plugin-late", { name: "late", range: "^0.5.0" });
      instancePackage(["usine-plugin-echo", "usine-plugin-late"]);
      const adapted: Array<string> = [];
      const adapter: PluginAdapter = {
        major: 1,
        adapt: (exported) =>
          Effect.sync(() => {
            adapted.push("echo");
            // SAFETY: the fixture is a plugin of the current contract, which this test adapter
            // presents as it is.
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a test adapter
            return exported as AnyPlugin;
          }),
      };
      const declared = [echo(), { name: "late", entry: { package: "usine-plugin-late" } }];
      const loads = yield* load(declared, { contract: "2.0.0", adapters: [adapter] });
      assert.deepStrictEqual(
        loads.map((loaded) => [loaded.origin.name, loaded._tag]),
        [
          ["echo", "Loaded"],
          ["late", "Refused"],
        ],
      );
      assert.deepStrictEqual(adapted, ["echo"]);
      const [loaded] = loads;
      assert(loaded?._tag === "Loaded");
      assert.deepStrictEqual([loaded.level, loaded.adapter], ["1", Option.some("1")]);

      // Without an adapter for the previous level, the plugin is refused.
      const unadapted = yield* load([echo()], { contract: "2.0.0" });
      assert.strictEqual(unadapted[0]?._tag, "Refused");

      // Adaptation starts at 2.0.0: a server at 1.0.0 refuses a 0.x plugin, even with an adapter.
      const early = yield* load([{ name: "late", entry: { package: "usine-plugin-late" } }], {
        contract: "1.0.0",
        adapters: [{ ...adapter, major: 0 }],
      });
      assert.deepStrictEqual(
        early.map((loaded) => loaded._tag),
        ["Refused"],
      );
      assert.deepStrictEqual(adapted, ["echo"]);

      // The loads become needs: an update for the adapted plugin, the reason for the refused one.
      const failures = yield* Effect.gen(function* () {
        yield* reportLoads();
        return yield* SourceFailures.use(({ current }) => current);
      }).pipe(Effect.provide(Layer.merge(LoadedPlugins.layer(loads), SourceFailures.layer)));
      assert.deepStrictEqual(
        failures.map(({ plugin, failure }) => [plugin, failure.code]),
        [
          ["echo", "usine.plugin_through_adapter"],
          ["late", "usine.plugin_not_loaded"],
        ],
      );
    }),
  );
});
