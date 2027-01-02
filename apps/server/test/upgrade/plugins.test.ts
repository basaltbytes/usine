// @module-tag git
// @module-tag timing
// These fixtures use synchronous subprocess operations.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { type SpawnSyncReturns, spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  // The synchronous fixture filesystem has no Effect FileSystem equivalent.
  // @effect-diagnostics-next-line nodeBuiltinImport:off
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
// Synchronous Node path callbacks retain the host platform’s path semantics.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { delimiter, join } from "node:path";
import { NodeServices } from "@effect/platform-node";
import { InstanceDirectory } from "@usine/core/instance";
import { jsonKey } from "@usine/core/json-key";
import { pluginAdapters } from "@usine/orchestrator/plugins/adapters";
import { Console, Duration, Effect, Layer, Option, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { afterEach, assert, beforeEach, describe, it } from "@effect/vitest";
import { LifecycleOptions, UpgradeCommand } from "../../src/cli.ts";
import { failureMessage } from "../../src/failure-message.ts";
import { CONTRACT_PACKAGE, installedVersion } from "../../src/plugins/loader.ts";
import { PackageLookupError } from "../../src/registry.ts";
import { PluginUpgradeSources, releaseAdapters } from "../../src/upgrade/plugins.ts";
import { upgrade } from "../../src/upgrade/upgrade.ts";

const SCENARIO_TIMEOUT_MS = 60_000;

// Answers `npm view <name>@<version> version` with the version it is asked for, and
// `npm view ... dependencies` with none, except for `@usine/server`, whose release depends on the
// `@usine/plugin` of its own version. With a fake-npm-12 file, prints it in an array, as npm 12 does.
// Answers `npm view <name>@<version> peerDependencies` from the fake-registry folder where it runs,
// as the `.npmrc` there would choose the registry. Records `npm install`, which also adds a line to
// `pnpm-workspace.yaml` if the folder has one, as pnpm 12 does.
const FAKE_NPM = `#!/bin/sh
if [ "$1" = view ]; then
  case "$3" in
    version) echo "\\"\${2##*@}\\"" ;;
    dependencies)
      case "$2" in
        @usine/server@*)
          dependencies="{\\"@usine/plugin\\": \\"\${2##*@}\\"}"
          [ -e fake-npm-12 ] && dependencies="[$dependencies]"
          echo "$dependencies"
          ;;
        *) echo '{}' ;;
      esac
      ;;
    peerDependencies) cat "fake-registry/$2.json" ;;
  esac
  exit 0
fi
if [ "$1" = install ]; then
  echo install >> fake-npm.log
  [ -e pnpm-workspace.yaml ] && echo "# install" >> pnpm-workspace.yaml
  exit 0
fi
exit 1
`;

const GIT_IDENTITY = {
  GIT_AUTHOR_NAME: "usine test",
  GIT_AUTHOR_EMAIL: "test@usine.invalid",
  GIT_COMMITTER_NAME: "usine test",
  GIT_COMMITTER_EMAIL: "test@usine.invalid",
};

const folders: Array<string> = [];
const originalEnvironment = { ...process.env };

const temporaryFolder = (prefix: string) => {
  const folder = mkdtempSync(join(tmpdir(), prefix));
  folders.push(folder);
  return folder;
};

beforeEach(() => {
  const bin = temporaryFolder("usine-fake-npm-");
  writeFileSync(join(bin, "npm"), FAKE_NPM);
  chmodSync(join(bin, "npm"), 0o755);
  // The upgrade runs npm and git from the PATH of the process.
  // @effect-diagnostics-next-line processEnv:off
  Object.assign(process.env, GIT_IDENTITY, { PATH: `${bin}${delimiter}${process.env.PATH}` });
});

afterEach(() => {
  for (const key of Object.keys(process.env)) {
    // The fixture adds the git identity, which another test file must not see.
    // @effect-diagnostics-next-line processEnv:off
    if (!(key in originalEnvironment)) delete process.env[key];
  }
  Object.assign(process.env, originalEnvironment);
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

const git = (directory: string, ...args: ReadonlyArray<string>) =>
  spawnSync("git", args, { cwd: directory, encoding: "utf8" }).stdout.trim();

const Overrides = Schema.Struct({
  overrides: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
});

/** The `overrides` of the instance's `package.json`, or `undefined` when it has none. */
const overridesOf = (directory: string) =>
  // The fixture reads the file that the upgrade wrote.
  // @effect-diagnostics-next-line schemaSync:off
  Schema.decodeSync(Schema.fromJsonString(Overrides))(
    readFileSync(join(directory, "package.json"), "utf8"),
  ).overrides;

/**
 * Installs a fake `fixture-plugin` package whose peer range on `@usine/plugin` is `range` in the
 * `node_modules` of `directory`, which is the instance or its `plugins` folder.
 */
const installFixture = (directory: string, range: string) => {
  const folder = join(directory, "node_modules", "fixture-plugin");
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    join(folder, "package.json"),
    jsonKey({
      name: "fixture-plugin",
      version: "1.0.0",
      peerDependencies: { "@usine/plugin": range },
    }),
  );
};

/**
 * Creates a stopped instance whose `package.json` is `manifest`, that declares the plugins
 * `plugins` in `usine.yaml` with their packages, and commits it.
 */
const instance = (manifest: Schema.JsonObject, plugins: Readonly<Record<string, string>>) => {
  const directory = InstanceDirectory.make(temporaryFolder("usine-upgrade-plugins-"));
  writeFileSync(join(directory, "package.json"), `${jsonKey(manifest)}\n`);
  writeFileSync(join(directory, "package-lock.json"), "{}\n");
  writeFileSync(
    join(directory, "usine.yaml"),
    `plugins:\n${Object.entries(plugins)
      .map(([name, packageName]) => `  ${name}:\n    package: ${packageName}\n`)
      .join("")}`,
  );
  writeFileSync(join(directory, ".gitignore"), ".usine/\nnode_modules/\nfake-npm.log\n");
  git(directory, "init", "--quiet");
  git(directory, "add", "-A");
  git(directory, "commit", "--quiet", "-m", "Create the instance");
  return directory;
};

/**
 * Serves a target release that ships `@usine/plugin` `contract`, and published ranges from
 * `published`, by package.
 */
const sources = (contract: string, published: Readonly<Record<string, string>> = {}) =>
  Layer.mergeAll(
    NodeServices.layer,
    FetchHttpClient.layer,
    Layer.succeed(PluginUpgradeSources)({
      releaseContract: () => Effect.succeedSome(contract),
      publishedRange: (_directory, name) => Effect.succeed(Option.fromUndefinedOr(published[name])),
    }),
  );

/** Reads the target release from the fake npm registry, as `usine upgrade` does. */
const registrySources = Layer.mergeAll(
  NodeServices.layer,
  FetchHttpClient.layer,
  PluginUpgradeSources.layer.pipe(Layer.provide(NodeServices.layer)),
);

const options = LifecycleOptions.make({
  timeout: Option.some(Duration.seconds(20)),
  wait: false,
});

const upgradeTo = (version: string) =>
  UpgradeCommand.make({ version: Option.some(version), check: false, options });

/** Runs the npm of the host, outside the fake one, with its own cache and no user `.npmrc`. */
const realNpm = (cwd: string, args: ReadonlyArray<string>): SpawnSyncReturns<string> => {
  const home = temporaryFolder("usine-npm-home-");
  return spawnSync("npm", ["--offline", "--no-audit", "--no-fund", ...args], {
    cwd,
    encoding: "utf8",
    env: {
      ...originalEnvironment,
      npm_config_cache: join(home, "cache"),
      npm_config_userconfig: join(home, "npmrc"),
    },
  });
};

/**
 * Packs `@usine/plugin` 2.0.0 and a `fixture-plugin` whose peer range accepts only 1.x, and
 * installs both from the tarballs with `overrides` and no flag that turns npm's peer check off.
 * Returns the outcome of the install without `overrides`, then with them.
 */
const npmInstalls = (overrides: Schema.Json) => {
  const root = temporaryFolder("usine-npm-overrides-");
  const packages = {
    contract: { name: "@usine/plugin", version: "2.0.0" },
    plugin: {
      name: "fixture-plugin",
      version: "1.0.0",
      peerDependencies: { "@usine/plugin": "^1.0.0" },
    },
  };
  const tarballs = join(root, "instance", "tarballs");
  mkdirSync(tarballs, { recursive: true });
  for (const [folder, manifest] of Object.entries(packages)) {
    mkdirSync(join(root, folder));
    writeFileSync(join(root, folder, "package.json"), jsonKey({ ...manifest, main: "index.js" }));
    writeFileSync(join(root, folder, "index.js"), "module.exports = {};\n");
    const packed = realNpm(tarballs, ["pack", join(root, folder)]);
    assert.strictEqual(packed.status, 0, packed.stderr);
  }
  const dependencies = {
    "@usine/plugin": "file:tarballs/usine-plugin-2.0.0.tgz",
    "fixture-plugin": "file:tarballs/fixture-plugin-1.0.0.tgz",
  };
  const instanceFolder = join(root, "instance");
  writeFileSync(join(instanceFolder, "package.json"), jsonKey({ name: "factory", dependencies }));
  const without = realNpm(instanceFolder, ["install"]);
  writeFileSync(
    join(instanceFolder, "package.json"),
    jsonKey({ name: "factory", dependencies, overrides }),
  );
  const withOverrides = realNpm(instanceFolder, ["install"]);
  return { without, withOverrides };
};

describe("usine upgrade with declared plugins", { timeout: SCENARIO_TIMEOUT_MS }, () => {
  it.live(
    "refuses, during 0.x, a release whose @usine/plugin a declared plugin doesn't accept",
    () =>
      Effect.gen(function* () {
        const manifest = { name: "factory", dependencies: { "@usine/server": "0.5.0" } };
        const directory = instance(manifest, {
          fixture: "fixture-plugin",
          remote: "remote-plugin",
        });
        installFixture(directory, "^0.5.0");
        const before = readFileSync(join(directory, "package.json"), "utf8");

        const refused = yield* upgrade(directory, upgradeTo("0.6.0")).pipe(
          Effect.flip,
          Effect.provide(sources("0.6.0", { "remote-plugin": "^0.6.0" })),
        );

        assert(refused._tag === "PluginRefusedError");
        assert.strictEqual(refused.contract, "0.6.0");
        assert.deepEqual(
          refused.plugins.map(({ name, package: packageName }) => [name, packageName]),
          [["fixture", "fixture-plugin"]],
        );
        const message = failureMessage(refused);
        assert.include(message, "fixture (fixture-plugin)");
        assert.include(message, "@usine/plugin ^0.5.0");
        assert.notInclude(message, "remote");
        assert.strictEqual(readFileSync(join(directory, "package.json"), "utf8"), before);
        assert.strictEqual(git(directory, "log", "--format=%s"), "Create the instance");
        assert.strictEqual(git(directory, "status", "--porcelain"), "");
      }),
  );

  // Catches a refusal that comes after the plugin check, whose registry error would replace it.
  it.live("refuses an older release before it looks up a declared plugin", () =>
    Effect.gen(function* () {
      const manifest = { name: "factory", dependencies: { "@usine/server": "0.6.0" } };
      const directory = instance(manifest, { remote: "remote-plugin" });
      const unreachable = Layer.succeed(PluginUpgradeSources)({
        releaseContract: (_directory, spec) =>
          Effect.fail(
            PackageLookupError.make({ packageName: "@usine/server", spec, reason: "timed out" }),
          ),
        publishedRange: () => Effect.succeedNone,
      });

      const refused = yield* upgrade(directory, upgradeTo("0.5.0")).pipe(
        Effect.flip,
        Effect.provide([NodeServices.layer, FetchHttpClient.layer, unreachable]),
      );

      assert.strictEqual(refused._tag, "UpgradeError");
      assert.include(failureMessage(refused), "0.5.0 is older than the installed 0.6.0.");
    }),
  );

  it.live("omits the upgrade hint and refuses 1.0.0 when a plugin accepts only 0.x", () =>
    Effect.gen(function* () {
      const manifest = { name: "factory", dependencies: { "@usine/server": "0.9.0" } };
      const directory = instance(manifest, { fixture: "fixture-plugin" });
      installFixture(directory, "^0.9.0");
      const command = upgradeTo("1.0.0");
      const release = sources("1.0.0");

      const lines: Array<string> = [];
      yield* upgrade(directory, UpgradeCommand.make({ ...command, check: true })).pipe(
        Effect.provide(release),
        Effect.provideService(Console.Console, {
          ...globalThis.console,
          log: (line) => lines.push(String(line)),
        }),
      );
      const output = lines.join("\n");
      assert.include(output, "fixture (fixture-plugin) refuses this release");
      assert.notInclude(output, "Run usine upgrade");

      const refused = yield* upgrade(directory, command).pipe(Effect.flip, Effect.provide(release));
      assert(refused._tag === "PluginRefusedError");
      assert.strictEqual(refused.contract, "1.0.0");
      assert.deepEqual(
        refused.plugins.map(({ name }) => name),
        ["fixture"],
      );
      assert.strictEqual(overridesOf(directory), undefined);
      assert.strictEqual(git(directory, "log", "--format=%s"), "Create the instance");
    }),
  );

  it.live(
    "writes the overrides entry of a plugin that an adapter serves, and removes it once the plugin accepts the release",
    () =>
      Effect.gen(function* () {
        const manifest = {
          name: "factory",
          dependencies: { "@usine/server": "1.4.0", "fixture-plugin": "1.0.0" },
          overrides: { "gone-plugin": { "@usine/plugin": "1.4.0" }, "left-alone": "1.0.0" },
        };
        const directory = instance(manifest, { fixture: "fixture-plugin" });
        installFixture(directory, "^1.0.0");
        const fakeLevel = sources("2.0.0");

        yield* upgrade(directory, upgradeTo("2.0.0")).pipe(Effect.provide(fakeLevel));

        const written = readFileSync(join(directory, "package.json"), "utf8");
        assert.include(written, '"@usine/server": "2.0.0"');
        assert.deepEqual(overridesOf(directory), {
          "left-alone": "1.0.0",
          "fixture-plugin": { "@usine/plugin": "2.0.0" },
        });
        assert.strictEqual(readFileSync(join(directory, "fake-npm.log"), "utf8"), "install\n");
        assert.strictEqual(
          git(directory, "log", "-1", "--format=%s"),
          "Pin @usine/server to 2.0.0",
        );

        // The entry that the upgrade wrote is what lets npm install the plugin.
        const { without, withOverrides } = npmInstalls({
          "fixture-plugin": overridesOf(directory)?.["fixture-plugin"] ?? null,
        });
        assert.notStrictEqual(without.status, 0);
        assert.include(without.stderr, "ERESOLVE");
        assert.strictEqual(withOverrides.status, 0, withOverrides.stderr);

        // The plugin accepts the server's version now: a run at the same release removes it, and
        // commits the settings that the install changed.
        installFixture(directory, "^2.0.0");
        writeFileSync(join(directory, "pnpm-workspace.yaml"), "minimumReleaseAge: 1440\n");
        git(directory, "add", "pnpm-workspace.yaml");
        git(directory, "commit", "--quiet", "-m", "Set the release age");

        yield* upgrade(directory, upgradeTo("2.0.0")).pipe(Effect.provide(fakeLevel));

        assert.deepEqual(overridesOf(directory), { "left-alone": "1.0.0" });
        assert.strictEqual(
          readFileSync(join(directory, "fake-npm.log"), "utf8"),
          "install\ninstall\n",
        );
        assert.strictEqual(
          git(directory, "log", "-1", "--format=%s"),
          "Update the @usine/plugin overrides of the plugins",
        );
        assert.strictEqual(git(directory, "status", "--porcelain"), "");

        // Nothing to change: the run leaves package.json and the install alone.
        yield* upgrade(directory, upgradeTo("2.0.0")).pipe(Effect.provide(fakeLevel));

        assert.strictEqual(
          readFileSync(join(directory, "fake-npm.log"), "utf8"),
          "install\ninstall\n",
        );
      }),
  );

  // The instance's own npm installs neither: an overrides entry there would do nothing, and the copy
  // in node_modules isn't the one that loads.
  it.live("reads the range of a plugin of the plugins folder, and writes no overrides", () =>
    Effect.gen(function* () {
      const manifest = {
        name: "factory",
        dependencies: { "@usine/server": "1.4.0", "fixture-plugin": "1.0.0" },
      };
      const directory = instance(manifest, { fixture: "fixture-plugin" });
      installFixture(directory, "^2.0.0");
      const plugins = join(directory, "plugins");
      installFixture(plugins, "^1.0.0");
      writeFileSync(
        join(plugins, "package.json"),
        jsonKey({ private: true, dependencies: { "fixture-plugin": "1.0.0" } }),
      );

      const refused = yield* upgrade(directory, upgradeTo("3.0.0")).pipe(
        Effect.flip,
        Effect.provide(sources("3.0.0")),
      );
      assert(refused._tag === "PluginRefusedError");

      yield* upgrade(directory, upgradeTo("2.0.0")).pipe(Effect.provide(sources("2.0.0")));
      assert.isUndefined(overridesOf(directory));
    }),
  );

  it.live("reads a missing plugin of the plugins folder at its version, from that registry", () =>
    Effect.gen(function* () {
      const manifest = { name: "factory", dependencies: { "@usine/server": "0.5.0" } };
      const directory = instance(manifest, { fixture: "fixture-plugin" });
      const plugins = join(directory, "plugins");
      const publish = (folder: string, version: string, range: string) => {
        const registry = join(folder, "fake-registry");
        mkdirSync(registry, { recursive: true });
        writeFileSync(
          join(registry, `fixture-plugin@${version}.json`),
          jsonKey({ "@usine/plugin": range }),
        );
      };
      publish(directory, "latest", "^0.7.0");
      publish(directory, "1.0.0", "^0.7.0");
      publish(plugins, "latest", "^0.7.0");
      publish(plugins, "1.0.0", "^0.6.0");
      writeFileSync(
        join(plugins, "package.json"),
        jsonKey({ private: true, dependencies: { "fixture-plugin": "1.0.0" } }),
      );

      const refused = yield* upgrade(directory, upgradeTo("0.7.0")).pipe(
        Effect.flip,
        Effect.provide(registrySources),
      );
      assert(refused._tag === "PluginRefusedError");
      assert.include(failureMessage(refused), "@usine/plugin ^0.6.0");

      yield* upgrade(directory, upgradeTo("0.6.0")).pipe(Effect.provide(registrySources));
      assert.include(readFileSync(join(directory, "package.json"), "utf8"), "0.6.0");
    }),
  );

  // The instance's copy and the npm package of the same name are other packages.
  it.live("refuses a release while a plugin from a Git repository isn't installed", () =>
    Effect.gen(function* () {
      const manifest = { name: "factory", dependencies: { "@usine/server": "1.4.0" } };
      const directory = instance(manifest, { fixture: "fixture-plugin" });
      installFixture(directory, "^2.0.0");
      const plugins = join(directory, "plugins");
      mkdirSync(plugins);
      writeFileSync(
        join(plugins, "package.json"),
        jsonKey({ private: true, dependencies: { "fixture-plugin": "github:acme/fixture#v1" } }),
      );

      const refused = yield* upgrade(directory, upgradeTo("2.0.0")).pipe(
        Effect.flip,
        Effect.provide(sources("2.0.0", { "fixture-plugin": "^2.0.0" })),
      );

      assert(refused._tag === "PluginRefusedError");
      assert.include(failureMessage(refused), "run npx usine plugin add github:acme/fixture#v1.");
    }),
  );

  for (const npm of ["npm 11", "npm 12"]) {
    it.live(`moves the packages of the server with ${npm}, and no plugin package`, () =>
      Effect.gen(function* () {
        const manifest = {
          name: "factory",
          dependencies: {
            "@usine/server": "1.4.0",
            "@usine/plugin": "1.4.0",
            "@usine/plugin-sentry": "0.3.0",
          },
        };
        const directory = instance(manifest, {});
        if (npm === "npm 12") writeFileSync(join(directory, "fake-npm-12"), "");

        yield* upgrade(directory, upgradeTo("2.0.0")).pipe(Effect.provide(registrySources));

        const text = readFileSync(join(directory, "package.json"), "utf8");
        assert.include(text, '"@usine/plugin":"2.0.0"');
        assert.include(text, '"@usine/plugin-sentry":"0.3.0"');
      }),
    );
  }

  it.live("reads the range of a declared plugin that isn't installed from the registry", () =>
    Effect.gen(function* () {
      const manifest = { name: "factory", dependencies: { "@usine/server": "2.0.0" } };
      const directory = instance(manifest, { fixture: "fixture-plugin" });

      yield* upgrade(directory, upgradeTo("2.0.0")).pipe(
        Effect.provide(sources("2.0.0", { "fixture-plugin": "^1.2.0" })),
      );

      assert.deepEqual(overridesOf(directory), {
        "fixture-plugin": { "@usine/plugin": "2.0.0" },
      });
      assert.strictEqual(readFileSync(join(directory, "fake-npm.log"), "utf8"), "install\n");
    }),
  );

  it.live(
    "moves an instance from 1.x to 2.0.0 with a 1.x plugin, and refuses 3.0.0, through the registry sources",
    () =>
      Effect.gen(function* () {
        const manifest = {
          name: "factory",
          dependencies: { "@usine/server": "1.4.0", "fixture-plugin": "1.0.0" },
        };
        const directory = instance(manifest, { fixture: "fixture-plugin" });
        installFixture(directory, "^1.0.0");

        // A release at 3.0.0 ships the adapter of 2.x only.
        const refused = yield* upgrade(directory, upgradeTo("3.0.0")).pipe(
          Effect.flip,
          Effect.provide(registrySources),
        );

        assert(refused._tag === "PluginRefusedError");
        assert.strictEqual(refused.contract, "3.0.0");
        assert.deepEqual(
          refused.plugins.map(({ name }) => name),
          ["fixture"],
        );
        assert.strictEqual(git(directory, "log", "--format=%s"), "Create the instance");

        // A release at 2.0.0 ships the adapter of 1.x, which the running server doesn't have.
        yield* upgrade(directory, upgradeTo("2.0.0")).pipe(Effect.provide(registrySources));

        assert.deepEqual(overridesOf(directory), {
          "fixture-plugin": { "@usine/plugin": "2.0.0" },
        });
        assert.strictEqual(readFileSync(join(directory, "fake-npm.log"), "utf8"), "install\n");
        assert.strictEqual(
          git(directory, "log", "-1", "--format=%s"),
          "Pin @usine/server to 2.0.0",
        );
      }),
  );
});

describe("releaseAdapters", () => {
  it("returns the majors of the adapters that this server ships for its own @usine/plugin", () => {
    const contract = installedVersion(createRequire(import.meta.url), CONTRACT_PACKAGE);
    assert(Option.isSome(contract));

    assert.deepEqual(
      releaseAdapters(contract.value).map(({ major }) => major),
      pluginAdapters.map(({ major }) => major),
    );
  });
});
