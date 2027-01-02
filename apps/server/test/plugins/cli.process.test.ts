// @module-tag git
// @module-tag timing
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { jsonKey } from "@usine/core/json-key";
import { DateTime, Duration, Effect, FileSystem, Path, Schema } from "effect";
import { sqliteTempDirectory } from "../../../../tooling/test/sqlite.mts";
import { DEFAULT_LOG_LEVEL, Port } from "../../src/cli.ts";
import { runCommand } from "../../src/command.ts";
import { holdFileLock } from "../../src/file-lock.ts";
import {
  instanceFiles,
  InstanceLaunch,
  InstanceRecord,
  ProcessId,
} from "../../src/instance/record.ts";
import { sourceText } from "../../src/plugins/source.ts";
import { cli, runCli } from "../support/up.ts";
import { echoName, echoPackage } from "./echo.ts";
import { pluginRepository } from "./repository.ts";

/** Creates an instance folder that never started, and a Git repository that has echo. */
const newInstance = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.makeTempDirectoryScoped({
    directory: sqliteTempDirectory(),
    prefix: "usine-plugin-cli-",
  });
  const repository = yield* pluginRepository(root, echoName, echoPackage);
  const source = sourceText(repository);
  const directory = path.join(root, "instance");
  const agents = path.join(directory, "agents");
  yield* fileSystem.makeDirectory(agents, { recursive: true });
  const write = (file: string, text: string) =>
    fileSystem.writeFileString(path.join(directory, file), text);
  yield* write("usine.yaml", jsonKey({ version: 2, repos: [{ name: "YOUR_ORG/YOUR_REPO" }] }));
  yield* write("echo.yaml", "greeting: hello\n");
  const plugin = (...args: ReadonlyArray<string>) =>
    Effect.sync(() => runCli(directory, ["plugin", ...args]));
  return {
    root,
    directory,
    agents,
    plugins: path.join(directory, "plugins"),
    source,
    write,
    plugin,
    /** Runs `usine plugin` with `args`, which succeeds, and returns its output. */
    printed: (...args: ReadonlyArray<string>) =>
      plugin(...args).pipe(
        Effect.map(({ status, stdout, stderr }) => {
          assert.strictEqual(status, 0, stderr);
          return stdout;
        }),
      ),
  };
});

/** The record of a `usine up` that runs, with the PID of this process. */
const runningRecord = InstanceRecord.make({
  pid: ProcessId.make(process.pid),
  version: "0.10.1",
  startedAt: DateTime.makeUnsafe("2027-01-02T08:00:00.000Z"),
  launch: InstanceLaunch.make({
    node: process.execPath,
    nodeOptions: [],
    script: "/opt/usine/dist/main.js",
    port: Port.make(8112),
    logLevel: DEFAULT_LOG_LEVEL,
    allowVolatileInstance: false,
  }),
});

const scripts = { usine: "usine" };
const dependencies = { "@usine/server": "0.10.1" };
const forms: ReadonlyArray<{
  readonly folder: string;
  readonly manifest?: Schema.JsonObject;
  readonly usine: string;
}> = [
  { folder: "without a package.json", usine: "usine" },
  {
    folder: "that create-usine makes with npm",
    manifest: { scripts, dependencies },
    usine: "npm run usine --",
  },
  {
    folder: "that create-usine makes with pnpm",
    manifest: { packageManager: "pnpm@11.20.0", scripts, dependencies },
    usine: "pnpm usine",
  },
];

const missingPackage = "usine-plugin-missing";

/** A `usine.yaml` that declares echo. */
const declaredEcho = jsonKey({
  version: 2,
  repos: [],
  plugins: { [echoName]: { package: echoPackage } },
});

describe("usine plugin", { timeout: 60_000 }, () => {
  for (const { folder, manifest, usine } of forms) {
    // A folder from create-usine has no global `usine`, so the printed commands didn't run there.
    it.live(`prints commands that run in a folder ${folder}`, () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const { directory, plugins, source, write, plugin, printed } = yield* newInstance;
        if (manifest !== undefined) yield* write("package.json", jsonKey(manifest));
        yield* write(
          "usine.yaml",
          jsonKey({ version: 2, repos: [], plugins: { missing: { package: missingPackage } } }),
        );
        const { folder: state, lock, record } = instanceFiles(directory);
        yield* fileSystem.makeDirectory(state);
        // The commands find an instance that is starting, and then one that runs.
        yield* holdFileLock(lock, Duration.seconds(1));

        const undeclared = yield* printed("add", source);
        assert.include(undeclared, `Run ${usine} config edit plugin echo to declare it.\n`);
        const { stdout: added, stderr } = yield* plugin("add", source, "--entry", "echo.yaml");
        assert.include(added, `Change it with ${usine} config from now on.\n`);
        assert.include(added, `Run ${usine} restart to load it.\n`);
        assert.include(stderr, `isn't installed; run ${usine} plugin add ${missingPackage}`);
        const running = yield* Schema.encodeEffect(InstanceRecord)(runningRecord);
        yield* fileSystem.writeFileString(record, jsonKey(running));
        const again = yield* printed("add", source, "--entry", "echo.yaml");
        const edit = `Run ${usine} config edit plugin echo to change it.\n`;
        assert.include(again, `The entry of echo is unchanged. ${edit}`);
        yield* fileSystem.remove(`${plugins}/node_modules`, { recursive: true });
        const listed = yield* printed("list");
        assert.include(listed, `echo isn't installed. Run ${usine} plugin add ${source}.\n`);
        const removed = yield* printed("remove", "echo");
        assert.include(removed, `Run ${usine} restart to unload it.\n`);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );
  }

  // Catches a list that says it couldn't change a file that it only reads.
  it.live("says whether it reads or changes a plugins/package.json that isn't JSON", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const { directory, plugins, source, write, plugin } = yield* newInstance;
      yield* fileSystem.makeDirectory(plugins);
      yield* write("plugins/package.json", "<<<<<<< HEAD\n{}\n");
      const file = `${yield* fileSystem.realPath(directory)}/plugins/package.json`;
      const failures = [
        { args: ["list"], message: `Could not read ${file}: ` },
        { args: ["add", source], message: `Could not change ${file}: ` },
        { args: ["remove", "echo"], message: `Could not change ${file}: ` },
      ];
      for (const { args, message } of failures) {
        const { status, stderr } = yield* plugin(...args);
        assert.strictEqual(status, 1);
        assert.include(stderr, message);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // The script alone doesn't make the folder one that installs usine: the admin runs a global one.
  it.live("prints the global usine in a folder that has the script but not the server", () =>
    Effect.gen(function* () {
      const { write, printed } = yield* newInstance;
      yield* write("package.json", jsonKey({ scripts, dependencies: { [echoPackage]: "1.2.3" } }));
      yield* write("usine.yaml", declaredEcho);
      const listed = yield* printed("list");
      assert.include(listed, `echo isn't installed. Run usine plugin add ${echoPackage}@1.2.3.\n`);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // `npm run usine -- plugin add` would run `usine up plugin add` here.
  it.live("prints a command that runs the installed usine when the script is another command", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const { directory, source, write, printed } = yield* newInstance;
      yield* write(
        "package.json",
        jsonKey({
          scripts: { usine: "usine up" },
          dependencies: { ...dependencies, [echoPackage]: source },
        }),
      );
      yield* write("usine.yaml", declaredEcho);
      // An install of the server links its binary here. The instance can be on a file system that
      // runs no files, such as /dev/shm, so the binary is in another folder.
      const installation = yield* fileSystem.makeTempDirectoryScoped();
      const binary = `${installation}/usine`;
      const script = `#!/bin/sh\nexec "${process.execPath}" "${cli}" "$@"\n`;
      yield* fileSystem.writeFileString(binary, script, { mode: 0o755 });
      const binaries = `${directory}/node_modules/.bin`;
      yield* fileSystem.makeDirectory(binaries, { recursive: true });
      yield* fileSystem.symlink(binary, `${binaries}/usine`);
      const listed = yield* printed("list");
      const command = `npx usine plugin add ${source}`;
      assert.include(listed, `echo isn't installed. Run ${command}.\n`);
      const { stdout } = yield* runCommand("sh", ["-c", command], directory, "50 seconds");
      assert.include(stdout, "Installed echo 1.2.3.\n");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // `usine restart` does nothing while the instance is stopped. After the first declaration, a
  // change of usine.yaml had no effect, and no output said so.
  it.live("prints usine up while stopped, and that the first declaration stores usine.yaml", () =>
    Effect.gen(function* () {
      const { source, printed } = yield* newInstance;
      const stored = "Stored usine.yaml. Change it with usine config from now on.\n";
      const first = yield* printed("add", source, "--entry", "echo.yaml");
      assert.include(first, `Installed echo 1.2.3.\n${stored}Run usine up to load it.\n`);
      const removed = yield* printed("remove", "echo");
      assert.strictEqual(removed, "Removed echo.\n");
      const second = yield* printed("add", source, "--entry", "echo.yaml");
      assert.include(second, "Installed echo 1.2.3.\nRun usine up to load it.\n");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("doesn't say that it stores usine.yaml in a folder without one", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const { directory, source, printed } = yield* newInstance;
      yield* fileSystem.remove(`${directory}/usine.yaml`);
      const added = yield* printed("add", source, "--entry", "echo.yaml");
      assert.include(added, "Installed echo 1.2.3.\nRun usine up to load it.\n");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // The error named usine.yaml, and came after the command that declares the plugin.
  it.live("names the refused entry file, then the command that declares the plugin", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const { agents, source, write, plugin } = yield* newInstance;
      const next = "Run usine config edit plugin echo to declare it.\n";
      for (const [text, problem] of [
        ["greeting: [1]\n", "bad.yaml (schema): greeting: Expected string\n"],
        ["package: other\n", `bad.yaml (schema): Expected package: ${echoPackage}.\n`],
        ["greeting: [\n", "bad.yaml (yaml): "],
      ] as const) {
        yield* write("bad.yaml", text);
        const { status, stdout, stderr } = yield* plugin("add", source, "--entry", "bad.yaml");
        assert.strictEqual(status, 1);
        assert.include(stdout, "Installed echo 1.2.3.\n");
        assert.notInclude(stdout, next);
        assert.include(stderr, problem);
        assert.isTrue(stderr.endsWith(next), stderr);
      }
      // A problem in another file of the folder isn't one of the entry file.
      yield* fileSystem.remove(agents, { recursive: true });
      const other = yield* plugin("add", source, "--entry", "echo.yaml");
      assert.include(other.stderr, "agents (read): ");
      assert.notInclude(other.stderr, "echo.yaml");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // npm installed a second copy, whose trial load failed with a log entry and an unclear reason.
  it.live("installs no plugin that ships with usine, and logs nothing", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const { plugins, write, plugin } = yield* newInstance;
      yield* write(".env", "USINE_LOG_LEVEL=info\n");
      for (const source of ["@usine/plugin-github", "@usine/plugin-github@latest"]) {
        const { status, stdout, stderr } = yield* plugin("add", source);
        assert.strictEqual(status, 1);
        assert.strictEqual(stdout, "");
        // A log entry would come before the error.
        assert.isTrue(stderr.startsWith("github ships with usine.\n"), stderr);
      }
      const installed = yield* fileSystem.exists(plugins);
      assert.isFalse(installed);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // While the entry of the bundled plugin is invalid, that plugin doesn't load, and so another
  // package could take its name.
  it.live("installs no other package with the name of a plugin that ships with usine", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const { root, plugins, write, plugin } = yield* newInstance;
      const other = yield* pluginRepository(root, "github", "usine-plugin-other");
      yield* write(
        "usine.yaml",
        jsonKey({ version: 2, repos: [], plugins: { github: { poll_interval: false } } }),
      );
      const { status, stderr } = yield* plugin("add", sourceText(other));
      assert.strictEqual(status, 1);
      assert.include(stderr, "wasn't installed: usine ships with a plugin named github.\n");
      const installed = yield* fileSystem.exists(`${plugins}/package.json`);
      assert.isFalse(installed);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // The command line printed the usage without the reason.
  it.live("names an unknown option before the usage", () =>
    Effect.gen(function* () {
      const { plugin } = yield* newInstance;
      const { status, stderr } = yield* plugin("add", "x", "--nope");
      assert.strictEqual(status, 1);
      assert.isTrue(stderr.startsWith("Unknown option --nope\n\nUsage:\n"), stderr);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
