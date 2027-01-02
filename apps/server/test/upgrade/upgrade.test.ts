// @module-tag git
// @module-tag timing
import { jsonKey } from "@usine/core/json-key";
import { fakeSystemctl, runCli, UNIT } from "../lifecycle/support.ts";
import { backupsOf, storePath, storeVersion, writeOldStore } from "../support/old-store.ts";
import { freePort } from "../support/port.ts";
import { sqliteTempDirectory } from "../../../../tooling/test/sqlite.mts";
// These fixtures use synchronous subprocess operations.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  // The synchronous fixture filesystem has no Effect FileSystem equivalent.
  // @effect-diagnostics-next-line nodeBuiltinImport:off
} from "node:fs";
import { tmpdir } from "node:os";
// Synchronous Node path callbacks retain the host platform’s path semantics.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { delimiter, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { NodeServices } from "@effect/platform-node";
import { InstanceDirectory } from "@usine/core/instance";
import {
  Console,
  DateTime,
  Duration,
  Effect,
  FileSystem,
  Layer,
  Logger,
  Option,
  PlatformError,
} from "effect";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";
import { afterEach, assert, beforeEach, describe, it } from "@effect/vitest";
import { LifecycleOptions, Port, UpgradeCommand } from "../../src/cli.ts";
import { CommandError, runCommand } from "../../src/command.ts";
import { configCommand } from "../../src/configuration/cli.ts";
import { parseConfigCommand } from "../../src/configuration/command.ts";
import { status } from "../../src/status.ts";
import { startDetached } from "../../src/detach.ts";
import { failureMessage } from "../../src/failure-message.ts";
import { requestSystemUpgrade } from "../../src/upgrade/client.ts";
import { InstanceRecord, ProcessId, InstanceLaunch } from "../../src/instance/record.ts";
import { probeInstance } from "../../src/instance/state.ts";
import { PackageLookupError, resolveVersion } from "../../src/registry.ts";
import { stop } from "../../src/stop.ts";
import { PluginUpgradeSources } from "../../src/upgrade/plugins.ts";
import { upgrade } from "../../src/upgrade/upgrade.ts";

const SCENARIO_TIMEOUT_MS = 60_000;
const FIXTURE = fileURLToPath(new URL("../fixtures/instance.mjs", import.meta.url));

// Publishes different releases on latest and next and records installs. An install writes the pinned
// engine to a store path that names its version, keeps the previous one, and links
// node_modules/@usine/server to it, as pnpm does. With fake-npm-stale, it leaves the link as it is.
// Adds the lines of fake-npm-exclusions to pnpm-workspace.yaml, as pnpm 12 adds its exclusions.
const FAKE_NPM = `#!/bin/sh
if [ "$1" = view ]; then
  [ "$2" = "@usine/server@9.9.9" ] && exit 0
  case "$3" in
    version)
      case "$2" in
        @usine/server@next) echo '"2.1.0-next.2"' ;;
        @usine/server@latest) echo '"2.0.0"' ;;
        @usine/server@invalid) echo '"invalid"' ;;
        @usine/server@2.1.0-next.1) echo '"2.1.0-next.1"' ;;
        @usine/server@2.1.0) echo '"2.1.0"' ;;
        @usine/server@2.0.0) echo '"2.0.0"' ;;
        @usine/server@1.5.0) echo '"1.5.0"' ;;
        *) exit 1 ;;
      esac
      ;;
    dependencies) echo '{}' ;;
  esac
  exit 0
fi
if [ "$1" = install ]; then
  echo install >> fake-npm.log
  [ -e fake-npm-exclusions ] && cat fake-npm-exclusions >> pnpm-workspace.yaml
  [ -e fake-npm-stale ] && exit 0
  version=$(sed -n 's/.*"@usine\\/server": "\\(.*\\)".*/\\1/p' package.json)
  store=".pnpm/@usine+server@$version/node_modules/@usine/server"
  mkdir -p "node_modules/$store/dist" node_modules/@usine
  echo "{ \\"type\\": \\"module\\", \\"version\\": \\"$version\\" }" > "node_modules/$store/package.json"
  cat > "node_modules/$store/dist/main.js" <<EOF
process.env.USINE_FIXTURE_VERSION = "$version";
await import(${jsonKey(pathToFileURL(FIXTURE).href)});
EOF
  rm -rf node_modules/@usine/server
  ln -s "../$store" node_modules/@usine/server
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
const pids = new Set<number>();
const originalEnvironment = { ...process.env };

beforeEach(() => {
  const bin = mkdtempSync(join(tmpdir(), "usine-fake-npm-"));
  folders.push(bin);
  writeFileSync(join(bin, "npm"), FAKE_NPM);
  chmodSync(join(bin, "npm"), 0o755);
  // Native command fixtures and test registration inspect the host environment synchronously.
  // @effect-diagnostics-next-line processEnv:off
  Object.assign(process.env, GIT_IDENTITY, { PATH: `${bin}${delimiter}${process.env.PATH}` });
});

afterEach(() => {
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // The process has exited.
    }
  }
  pids.clear();
  for (const key of Object.keys(process.env)) {
    // The SDK test deliberately changes the host environment to verify tool isolation.
    // @effect-diagnostics-next-line processEnv:off
    if (!(key in originalEnvironment)) delete process.env[key];
  }
  Object.assign(process.env, originalEnvironment);
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

const services = Layer.mergeAll(
  NodeServices.layer,
  FetchHttpClient.layer,
  PluginUpgradeSources.layer.pipe(Layer.provide(NodeServices.layer)),
);

const run = <A, E>(
  effect: Effect.Effect<A, E, NodeServices.NodeServices | HttpClient.HttpClient>,
) => effect.pipe(Effect.provide(services));

const options = LifecycleOptions.make({
  timeout: Option.some(Duration.seconds(20)),
  wait: false,
});

/** Creates an empty instance folder, which the test removes at its end. */
const instanceFolder = () => {
  const directory = InstanceDirectory.make(
    mkdtempSync(join(sqliteTempDirectory(), "usine-upgrade-")),
  );
  folders.push(directory);
  return directory;
};

const git = (directory: string, ...args: ReadonlyArray<string>) =>
  spawnSync("git", args, { cwd: directory, encoding: "utf8" }).stdout.trim();

/** The entry point of an engine in the store of the fake npm. */
const storeEntryPoint = (directory: string, version: string) =>
  join(
    directory,
    `node_modules/.pnpm/@usine+server@${version}/node_modules/@usine/server/dist/main.js`,
  );

/** The entry point that the fake npm links to the installed engine. */
const linkedEntryPoint = (directory: string) =>
  join(directory, "node_modules", "@usine", "server", "dist", "main.js");

/**
 * Creates an instance that pins @usine/server and runs the fixture from the versioned store path of
 * `engine` in its node_modules. The store also holds the versions in `stored`. With `unit`, the
 * instance records that the systemd service runs it.
 */
const pinnedInstance = (
  pin = "1.0.0",
  {
    engine = pin,
    stored = [],
    unit = Option.none(),
  }: {
    readonly engine?: string;
    readonly stored?: ReadonlyArray<string>;
    readonly unit?: Option.Option<string>;
  } = {},
) =>
  Effect.gen(function* () {
    const directory = instanceFolder();
    for (const version of [...stored, engine, pin]) {
      writeFileSync(
        join(directory, "package.json"),
        `{\n  "name": "factory",\n  "dependencies": {\n    "@usine/server": "${version}"\n  }\n}\n`,
      );
      assert.strictEqual(spawnSync("npm", ["install"], { cwd: directory }).status, 0);
    }
    rmSync(join(directory, "fake-npm.log"));
    writeFileSync(join(directory, "package-lock.json"), "{}\n");
    writeFileSync(join(directory, ".gitignore"), ".usine/\nnode_modules/\nfake-npm*\n");
    git(directory, "init", "--quiet");
    git(directory, "add", "-A");
    git(directory, "commit", "--quiet", "-m", "Create the instance");
    mkdirSync(join(directory, ".usine"));
    const store = new DatabaseSync(join(directory, ".usine", "runtime.sqlite"));
    store.exec("CREATE TABLE runs (id TEXT)");
    store.close();
    if (Option.isSome(unit)) writeFileSync(join(directory, "fixture-unit"), unit.value);
    const launch = InstanceLaunch.make({
      node: process.execPath,
      nodeOptions: ["--experimental-strip-types", "--no-warnings"],
      script: storeEntryPoint(directory, engine),
      port: yield* freePort,
      logLevel: "Debug",
      noWeb: true,
      allowVolatileInstance: true,
    });
    const { pid } = yield* run(startDetached(directory, launch, Duration.seconds(30)));
    pids.add(pid);
    return { directory, pid, launch };
  });

/** Changes the pin without an install, as a switch to another branch does. Returns the new text. */
const editPin = (directory: InstanceDirectory, spec: string) => {
  const file = join(directory, "package.json");
  const text = readFileSync(file, "utf8").replace(
    /("@usine\/server": )"[^"]*"/u,
    (_, key: string) => `${key}"${spec}"`,
  );
  writeFileSync(file, text);
  return text;
};

const removeInstalledServer = (directory: InstanceDirectory) =>
  rmSync(join(directory, "node_modules", "@usine", "server"));

const implicit = UpgradeCommand.make({ version: Option.none(), check: false, options });

const requested = (version: string) =>
  UpgradeCommand.make({ ...implicit, version: Option.some(version) });

/** Returns what `effect` prints. */
const printed = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const lines: Array<string> = [];
    yield* effect.pipe(
      Effect.provideService(Console.Console, {
        ...globalThis.console,
        log: (line) => lines.push(String(line)),
      }),
    );
    return lines.join("\n");
  });

const checkPin = (directory: InstanceDirectory, command = implicit) =>
  printed(
    upgrade(directory, UpgradeCommand.make({ ...command, check: true })).pipe(
      Effect.provide(services),
    ),
  );

describe("usine upgrade", { timeout: SCENARIO_TIMEOUT_MS }, () => {
  it.live("checks the stored channel while running and upgrades the stopped instance", () =>
    Effect.gen(function* () {
      const { directory } = yield* pinnedInstance("2.1.0-next.1");
      const file = join(directory, "usine.yaml");
      mkdirSync(join(directory, "agents"));
      writeFileSync(file, "version: 2\nrepos: []\nsettings:\n  upgrade_channel: next\n");
      const command = yield* parseConfigCommand(["import", directory]);
      yield* configCommand(directory, command).pipe(Effect.provide(services));
      rmSync(file);

      const check = yield* checkPin(directory);
      assert.include(check, "next      2.1.0-next.2");
      assert.include(check, "Run usine upgrade to move the pin to 2.1.0-next.2.");
      const report = yield* run(status(directory));
      assert.include(
        report.lines,
        "  update    @usine/server 2.1.0-next.2 is available on next. Run usine upgrade.",
      );
      yield* stop(directory, options).pipe(Effect.provide(services));

      yield* upgrade(directory, implicit).pipe(Effect.provide(services));
      const manifest = () => readFileSync(join(directory, "package.json"), "utf8");
      assert.include(manifest(), '"@usine/server": "2.1.0-next.2"');
      const current = yield* checkPin(directory);
      assert.include(current, "The pin is up to date.");
      assert.notInclude(current, "Run usine upgrade");

      // The stable release is newer than its own prerelease.
      yield* upgrade(directory, requested("2.1.0")).pipe(Effect.provide(services));
      assert.include(manifest(), '"@usine/server": "2.1.0"');
    }),
  );

  // Catches a refusal that comes after the stop, the backup, or the pin change, and one that
  // compares the pin while another release is installed.
  it.live.each([
    { pin: "2.1.0-next.1", spec: "2.0.0", installed: true },
    { pin: "2.1.0-next.1", spec: "latest", installed: true },
    { pin: "^2.1.0-next.1", spec: "2.0.0", installed: true },
    { pin: "1.5.0", spec: "2.0.0", installed: true },
    { pin: "2.1.0-next.1+build.42", spec: "2.0.0", installed: false },
  ])("refuses $spec over $pin and changes nothing (installed: $installed)", (scenario) =>
    Effect.gen(function* () {
      const { pin, spec, installed } = scenario;
      const { directory, pid } = yield* pinnedInstance("2.1.0-next.1");
      const file = join(directory, "package.json");
      const manifest = editPin(directory, pin);
      if (!installed) removeInstalledServer(directory);
      const commit = git(directory, "rev-parse", "HEAD");
      const refusal = `2.0.0 is older than the installed ${installed ? "2.1.0-next.1" : pin}. To go back, restore a backup. https://docs.usine.dev/guides/restore-instance-state/`;

      const refused = yield* upgrade(directory, requested(spec)).pipe(Effect.flip);

      assert(refused._tag === "UpgradeError");
      assert.strictEqual(failureMessage(refused), refusal);
      assert.strictEqual(readFileSync(file, "utf8"), manifest);
      assert.strictEqual(git(directory, "rev-parse", "HEAD"), commit);
      assert.isFalse(existsSync(join(directory, "fake-npm.log")));
      assert.isFalse(existsSync(join(directory, ".usine", "backups")));
      const state = yield* probeInstance(directory);
      assert(state._tag === "Running");
      assert.strictEqual(state.record.pid, pid);

      const check = yield* checkPin(directory, requested(spec));
      assert.include(check, refusal);
      assert.notInclude(check, "Run usine upgrade");
      yield* stop(directory, options);
    }).pipe(Effect.provide(services)),
  );

  // Catches a refusal that names the pin as the installed release after the pin changed without an
  // install, and one that reads a range without an installed release as a version.
  it.live.each([
    { pin: "2.1.0-next.1", installed: "2.0.0" },
    { pin: "2.1.0-next.1", installed: "1.5.0" },
    { pin: "^2.1.0-next.1", installed: null },
  ])("installs 2.0.0 over the pin $pin when $installed is installed", ({ pin, installed }) =>
    Effect.gen(function* () {
      const { directory } = yield* pinnedInstance(installed ?? "1.5.0");
      yield* stop(directory, options);
      editPin(directory, pin);
      if (installed === null) removeInstalledServer(directory);

      yield* upgrade(directory, requested("2.0.0"));

      assert.include(
        readFileSync(join(directory, "package.json"), "utf8"),
        '"@usine/server": "2.0.0"',
      );
      assert.strictEqual(readFileSync(join(directory, "fake-npm.log"), "utf8"), "install\n");
    }).pipe(Effect.provide(services)),
  );

  // Catches a comparison with the running version after an install without a restart.
  it.live("compares a requested release with the installed one, not the running one", () =>
    Effect.gen(function* () {
      const { directory } = yield* pinnedInstance("2.1.0-next.1", { engine: "1.5.0" });

      const refused = yield* upgrade(directory, requested("2.0.0")).pipe(Effect.flip);

      assert(refused._tag === "UpgradeError");
      assert.include(refused.message, "2.0.0 is older than the installed 2.1.0-next.1.");
      assert.isFalse(existsSync(join(directory, "fake-npm.log")));
      yield* stop(directory, options);
    }).pipe(Effect.provide(services)),
  );

  // Catches a fallback to the pin, which can name another release than the installed one.
  it.live.each([
    { problem: "unreadable", pin: "2.1.0-next.1" },
    { problem: "malformed", pin: "1.5.0" },
  ])("stops before any change when the installed package.json is $problem", ({ problem, pin }) =>
    Effect.gen(function* () {
      const { directory } = yield* pinnedInstance("2.0.0");
      yield* stop(directory, options);
      const manifest = editPin(directory, pin);
      const file = join(directory, "node_modules", "@usine", "server", "package.json");
      rmSync(file);
      // Reading a folder fails also when the tests run as root, which ignores the file mode.
      if (problem === "unreadable") mkdirSync(file);
      else writeFileSync(file, "{");

      const error = yield* upgrade(directory, requested("2.0.0")).pipe(Effect.flip);

      assert(error._tag === "InstanceManifestError");
      assert.strictEqual(error.path, file);
      assert.strictEqual(readFileSync(join(directory, "package.json"), "utf8"), manifest);
      assert.isFalse(existsSync(join(directory, "fake-npm.log")));
      assert.isFalse(existsSync(join(directory, ".usine", "backups")));
    }).pipe(Effect.provide(services)),
  );

  // Catches a registry answer that isn't a version and that passes every comparison as equal.
  it.live("installs nothing when the registry returns an invalid version", () =>
    Effect.gen(function* () {
      const { directory } = yield* pinnedInstance("2.0.0");
      yield* stop(directory, options);

      const error = yield* upgrade(directory, requested("invalid")).pipe(Effect.flip);

      assert(error._tag === "PackageLookupError");
      assert.strictEqual(error.reason, "invalid is not a release version");
      assert.isFalse(existsSync(join(directory, "fake-npm.log")));
    }).pipe(Effect.provide(services)),
  );

  // Catches a skip that compares only the pin or only the installed release, and one that names a
  // tag or a range as the newer release or that rewrites the pin.
  it.live.each([
    { pin: "latest", installed: "2.1.0-next.1", newer: "installed 2.1.0-next.1" },
    { pin: "^2.0.0", installed: "2.1.0", newer: "installed 2.1.0" },
    { pin: "2.1.0-next.1", installed: "1.5.0", newer: "pinned 2.1.0-next.1" },
    { pin: "2.1.0+build.42", installed: "2.1.0", newer: "pinned 2.1.0+build.42" },
    { pin: "v2.1.0", installed: "2.1.0", newer: "pinned v2.1.0" },
    { pin: "1.5.0", installed: "2.1.0-next.1", newer: "installed 2.1.0-next.1" },
  ])("skips latest over the pin $pin with $installed installed", ({ pin, installed, newer }) =>
    Effect.gen(function* () {
      const { directory } = yield* pinnedInstance(installed);
      yield* stop(directory, options);
      const manifest = editPin(directory, pin);

      const skipped = yield* printed(upgrade(directory, implicit));

      assert.strictEqual(
        skipped.split("\n").at(-1),
        `The latest release, 2.0.0, is older than the ${newer}.`,
      );
      assert.strictEqual(readFileSync(join(directory, "package.json"), "utf8"), manifest);
      assert.isFalse(existsSync(join(directory, "fake-npm.log")));
    }).pipe(Effect.provide(services)),
  );

  it.live("keeps the pin when the requested release is the installed one", () =>
    Effect.gen(function* () {
      const { directory } = yield* pinnedInstance("2.0.0");
      const lines = yield* printed(upgrade(directory, requested("2.0.0")));
      assert.strictEqual(lines, "@usine/server is already pinned to 2.0.0.");
      assert.isFalse(existsSync(join(directory, "fake-npm.log")));
      yield* stop(directory, options);
    }).pipe(Effect.provide(services)),
  );

  it.live("uses latest without stored settings and never recommends an older release", () =>
    Effect.gen(function* () {
      const { directory } = yield* pinnedInstance("2.1.0-next.1");
      const check = yield* checkPin(directory);
      assert.include(check, "latest    2.0.0");
      assert.include(check, "older than the pinned 2.1.0-next.1");
      assert.notInclude(check, "usine upgrade");
      const report = yield* run(status(directory));
      assert.include(
        report.lines,
        "  update    none, 2.1.0-next.1 is newer than the latest release (2.0.0)",
      );
      const skipped = yield* printed(upgrade(directory, implicit).pipe(Effect.provide(services)));
      assert.strictEqual(
        skipped.split("\n").at(-1),
        "The latest release, 2.0.0, is older than the pinned 2.1.0-next.1.",
      );
      assert.include(
        readFileSync(join(directory, "package.json"), "utf8"),
        '"@usine/server": "2.1.0-next.1"',
      );
      yield* stop(directory, options).pipe(Effect.provide(services));
    }),
  );

  // Catches a new version that backs up the store again right after the upgrade did.
  it.live("leaves one backup after the new version has migrated the store", () =>
    Effect.gen(function* () {
      const { directory, launch } = yield* pinnedInstance();
      yield* stop(directory, options).pipe(Effect.provide(services));
      yield* run(writeOldStore(directory));

      yield* upgrade(directory, implicit).pipe(Effect.provide(services));
      yield* runCli(
        directory,
        ["up", "--detach", "--port", String(launch.port), "--allow-volatile-instance"],
        { ...process.env, HTTPS_PROXY: "http://127.0.0.1:1" },
      );
      const state = yield* probeInstance(directory).pipe(Effect.provide(services));
      assert(state._tag === "Running");
      pids.add(state.record.pid);

      const version = yield* run(storeVersion(storePath(directory)));
      assert.strictEqual(version, "current");
      const backups = yield* run(backupsOf(directory));
      assert.lengthOf(backups, 1);
      yield* stop(directory, options).pipe(Effect.provide(services));
    }),
  );

  it.live(
    "backs up the stores, moves and commits the pin, installs, and restarts the instance",
    () =>
      Effect.gen(function* () {
        // The pin moved without a restart, so the store's writer isn't the pinned version.
        const { directory, pid, launch } = yield* pinnedInstance("1.5.0", { engine: "1.0.0" });
        const lines: Array<string> = [];

        yield* upgrade(directory, implicit).pipe(
          Effect.provide(services),
          Effect.provideService(Console.Console, {
            ...globalThis.console,
            log: (line) => lines.push(String(line)),
          }),
        );

        assert.include(
          readFileSync(join(directory, "package.json"), "utf8"),
          '"@usine/server": "2.0.0"',
        );
        assert.strictEqual(readFileSync(join(directory, "fake-npm.log"), "utf8"), "install\n");
        assert.strictEqual(
          git(directory, "log", "-1", "--format=%s"),
          "Pin @usine/server to 2.0.0",
        );
        assert.strictEqual(git(directory, "status", "--porcelain"), "");
        const backups = readdirSync(join(directory, ".usine", "backups"));
        assert.lengthOf(backups, 1);
        assert.match(backups[0] ?? "", /^runtime-\d{8}T\d{6}Z-1\.0\.0\.sqlite$/u);
        // Without this line, an operator who goes back later can't tell which file to restore.
        const printed = lines.flatMap((line) => /^Backed up .* to (.+)$/u.exec(line)?.[1] ?? []);
        assert.deepStrictEqual(printed, [join(directory, ".usine", "backups", backups[0] ?? "")]);
        assert.isTrue(existsSync(printed[0] ?? ""));
        const state = yield* probeInstance(directory).pipe(Effect.provide(services));
        assert(state._tag === "Running");
        pids.add(state.record.pid);
        assert.notStrictEqual(state.record.pid, pid);
        // The store path of 1.0.0 still exists, so starting the recorded script would run 1.0.0.
        assert.isTrue(existsSync(storeEntryPoint(directory, "1.0.0")));
        assert.deepStrictEqual(
          state.record.launch,
          InstanceLaunch.make({ ...launch, script: linkedEntryPoint(directory) }),
        );
        assert.strictEqual(state.record.version, "2.0.0");
        yield* stop(directory, options).pipe(Effect.provide(services));
      }),
  );

  // Catches an upgrade that leaves the settings that pnpm wrote uncommitted, and one that commits
  // an operator's own edit of them.
  it.live("commits pnpm-workspace.yaml only when the install changed it", () =>
    Effect.gen(function* () {
      const { directory } = yield* pinnedInstance();
      yield* stop(directory, options).pipe(Effect.provide(services));
      const workspace = join(directory, "pnpm-workspace.yaml");
      writeFileSync(workspace, "minimumReleaseAge: 1440\n");
      git(directory, "add", "-A");
      git(directory, "commit", "--quiet", "-m", "Set the release age");
      const exclusions = join(directory, "fake-npm-exclusions");
      writeFileSync(exclusions, "minimumReleaseAgeExclude:\n  - '@usine/server@1.5.0'\n");
      const upgradeTo = (version: string) =>
        upgrade(directory, requested(version)).pipe(Effect.provide(services));

      yield* upgradeTo("1.5.0");

      assert.include(readFileSync(workspace, "utf8"), "@usine/server@1.5.0");
      assert.strictEqual(git(directory, "log", "-1", "--format=%s"), "Pin @usine/server to 1.5.0");
      assert.strictEqual(git(directory, "status", "--porcelain"), "");

      rmSync(exclusions);
      writeFileSync(workspace, "minimumReleaseAge: 60\n");

      yield* upgradeTo("latest");

      assert.strictEqual(git(directory, "log", "-1", "--format=%s"), "Pin @usine/server to 2.0.0");
      assert.strictEqual(git(directory, "status", "--porcelain"), "M pnpm-workspace.yaml");
    }),
  );

  it.live("fails when a started engine without a record answers with the previous version", () =>
    Effect.gen(function* () {
      const { directory } = yield* pinnedInstance();
      writeFileSync(join(directory, "fake-npm-stale"), "");
      writeFileSync(join(directory, "fixture-unrecorded"), "");

      const error = yield* upgrade(directory, implicit).pipe(Effect.flip);

      const state = yield* probeInstance(directory);
      assert(state._tag === "Unrecorded" && Option.isSome(state.pid));
      pids.add(state.pid.value);
      assert(error._tag === "UpgradeFailedError");
      const message = failureMessage(error);
      assert.include(
        message,
        `Expected @usine/server 2.0.0, but the instance runs 1.0.0 from ${linkedEntryPoint(directory)}. Before you roll back, stop the instance with usine stop.\n\nTo roll back to 1.0.0:`,
      );
    }).pipe(Effect.provide(services)),
  );

  it.live.each([
    {
      name: "the answered version over the one in the record",
      answer: '"1.5.0"',
      stale: false,
      runs: "1.5.0",
    },
    {
      name: "the version in the record when the answer isn't a version",
      answer: "null",
      stale: true,
      runs: "1.0.0",
    },
  ])("fails on $name", ({ answer, stale, runs }) =>
    Effect.gen(function* () {
      const { directory } = yield* pinnedInstance();
      if (stale) writeFileSync(join(directory, "fake-npm-stale"), "");
      writeFileSync(join(directory, "fixture-version-answer"), answer);

      const error = yield* upgrade(directory, implicit).pipe(Effect.flip);

      const state = yield* probeInstance(directory);
      assert(state._tag === "Running");
      pids.add(state.record.pid);
      assert.strictEqual(state.record.version, stale ? "1.0.0" : "2.0.0");
      assert(error._tag === "UpgradeFailedError");
      assert.include(
        failureMessage(error),
        `Expected @usine/server 2.0.0, but the instance runs ${runs} from`,
      );
    }).pipe(Effect.provide(services)),
  );

  it.live.each([
    { name: "without a warning when the record has the target", recorded: true },
    { name: "with a warning when there is no record", recorded: false },
  ])("succeeds on an answer that isn't a release version, $name", ({ recorded }) =>
    Effect.gen(function* () {
      const { directory } = yield* pinnedInstance();
      if (!recorded) writeFileSync(join(directory, "fixture-unrecorded"), "");
      writeFileSync(join(directory, "fixture-version-answer"), '"unknown"');
      const warnings: Array<unknown> = [];
      const logger = Logger.make<unknown, void>(({ logLevel, message }) => {
        if (logLevel === "Warn") warnings.push(Array.isArray(message) ? message[0] : message);
      });

      yield* upgrade(directory, implicit).pipe(Effect.provide(Logger.layer([logger])));

      const state = yield* probeInstance(directory);
      const pid =
        state._tag === "Running"
          ? Option.some(state.record.pid)
          : state._tag === "Unrecorded"
            ? state.pid
            : Option.none();
      assert(Option.isSome(pid));
      pids.add(pid.value);
      assert.strictEqual(
        warnings.includes("Could not check the version of the started engine"),
        !recorded,
      );
    }).pipe(Effect.provide(services)),
  );

  it.live("names the version and the script of a service that starts another engine", () =>
    Effect.gen(function* () {
      const { directory, launch } = yield* pinnedInstance("1.0.0", {
        stored: ["1.5.0"],
        unit: Option.some(UNIT),
      });
      const script = storeEntryPoint(directory, "1.5.0");
      const parent = mkdtempSync(join(tmpdir(), "usine-fake-systemctl-"));
      folders.push(parent);
      const environment = fakeSystemctl(
        directory,
        InstanceLaunch.make({ ...launch, script }),
        parent,
      );
      Object.assign(process.env, environment);
      // Differs from the 1.5.0 in the record, so the error shows which of the two the upgrade read.
      writeFileSync(join(directory, "fixture-version-answer"), '"1.4.0"');

      const error = yield* upgrade(directory, implicit).pipe(Effect.flip);

      const state = yield* probeInstance(directory);
      assert(state._tag === "Running");
      pids.add(state.record.pid);
      assert(error._tag === "UpgradeFailedError");
      assert.include(
        failureMessage(error),
        `Expected @usine/server 2.0.0, but the instance runs 1.4.0 from ${script}.`,
      );
      yield* stop(directory, options);
    }).pipe(Effect.provide(services)),
  );

  it.live("backs up after the stop, and starts the instance again when the backup fails", () =>
    Effect.gen(function* () {
      const { directory, pid } = yield* pinnedInstance();
      // A read-only folder doesn't fail the backup when the tests run as root.
      const fileSystem = yield* FileSystem.FileSystem;
      const fullDisk = FileSystem.make({
        ...fileSystem,
        makeTempDirectoryScoped: (folder) =>
          folder?.directory === join(directory, ".usine", "backups")
            ? Effect.fail(
                PlatformError.systemError({
                  _tag: "Unknown",
                  module: "FileSystem",
                  method: "makeTempDirectoryScoped",
                  pathOrDescriptor: folder.directory,
                  description: "no space left on device",
                }),
              )
            : fileSystem.makeTempDirectoryScoped(folder),
      });

      const error = yield* upgrade(directory, implicit).pipe(
        Effect.provideService(FileSystem.FileSystem, fullDisk),
        Effect.flip,
      );

      assert.strictEqual(error._tag, "RuntimeStoreBackupError");

      assert.include(
        readFileSync(join(directory, "package.json"), "utf8"),
        '"@usine/server": "1.0.0"',
      );
      const state = yield* probeInstance(directory);
      assert(state._tag === "Running");
      pids.add(state.record.pid);
      assert.notStrictEqual(state.record.pid, pid);
      yield* stop(directory, options);
    }).pipe(Effect.provide(services)),
  );

  it.live("names the checkout that a running engine comes from instead of moving a pin", () =>
    Effect.gen(function* () {
      const directory = instanceFolder();
      const launch = InstanceLaunch.make({
        node: process.execPath,
        nodeOptions: ["--experimental-strip-types", "--no-warnings"],
        script: FIXTURE,
        port: yield* freePort,
        logLevel: "Info",
        allowVolatileInstance: false,
      });
      const { pid } = yield* startDetached(directory, launch, Duration.seconds(30)).pipe(
        Effect.provide(services),
      );
      pids.add(pid);

      const refused = yield* upgrade(directory, implicit).pipe(
        Effect.flip,
        Effect.provide(services),
      );

      assert(refused._tag === "EngineOutsideInstanceError");
      assert.strictEqual(refused.script, FIXTURE);
      assert.isFalse(refused.packaged);
      yield* stop(directory, options).pipe(Effect.provide(services));
    }),
  );

  it.live(
    "gives the npm commands when the running engine is a global install behind a symlink",
    () =>
      Effect.gen(function* () {
        const directory = instanceFolder();
        const prefix = mkdtempSync(join(tmpdir(), "usine-global-"));
        folders.push(prefix);
        const engine = join(prefix, "lib", "node_modules", "@usine", "server");
        mkdirSync(join(engine, "dist"), { recursive: true });
        mkdirSync(join(prefix, "bin"));
        writeFileSync(join(engine, "package.json"), '{ "type": "module" }\n');
        writeFileSync(
          join(engine, "dist", "main.js"),
          `import ${jsonKey(pathToFileURL(FIXTURE).href)};\n`,
        );
        const script = join(prefix, "bin", "usine");
        symlinkSync(join(engine, "dist", "main.js"), script);
        const launch = InstanceLaunch.make({
          node: process.execPath,
          nodeOptions: ["--experimental-strip-types", "--no-warnings"],
          script,
          port: yield* freePort,
          logLevel: "Info",
          allowVolatileInstance: false,
        });
        const { pid } = yield* startDetached(directory, launch, Duration.seconds(30));
        pids.add(pid);

        const refused = yield* upgrade(directory, implicit).pipe(Effect.flip);

        assert(refused._tag === "EngineOutsideInstanceError");
        assert.strictEqual(refused.script, script);
        assert.include(
          failureMessage(refused),
          "run usine backup <file>, then npm install --global @usine/server@<version>, then usine restart.",
        );
        yield* stop(directory, options);
      }).pipe(Effect.provide(services)),
  );

  // Catches a service-managed installation that isn't upgraded through its server, and an older
  // release that reaches the server as an upgrade POST. The server decides about the running one.
  it.live("asks the server of a managed global install for any release that isn't older", () =>
    Effect.gen(function* () {
      const directory = instanceFolder();
      const prefix = mkdtempSync(join(tmpdir(), "usine-global-"));
      folders.push(prefix);
      const engine = join(prefix, "lib", "node_modules", "@usine", "server");
      const script = join(engine, "dist", "main.js");
      mkdirSync(join(engine, "dist"), { recursive: true });
      writeFileSync(join(engine, "package.json"), '{ "type": "module" }\n');
      writeFileSync(
        script,
        `process.env.USINE_FIXTURE_VERSION = "2.1.0-next.1";\nawait import(${jsonKey(pathToFileURL(FIXTURE).href)});\n`,
      );
      writeFileSync(join(directory, "fixture-unit"), UNIT);
      const launch = InstanceLaunch.make({
        node: process.execPath,
        nodeOptions: ["--experimental-strip-types", "--no-warnings"],
        script,
        port: yield* freePort,
        logLevel: "Info",
        allowVolatileInstance: false,
      });
      const { pid } = yield* startDetached(directory, launch, Duration.seconds(30));
      pids.add(pid);
      Object.assign(process.env, fakeSystemctl(directory, launch, prefix));
      const posts: Array<string> = [];
      const server = HttpClient.make((request) => {
        if (request.method === "POST" && request.body._tag === "Uint8Array")
          posts.push(new TextDecoder().decode(request.body.body));
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            request.method === "GET"
              ? Response.json({
                  running: "2.1.0-next.1",
                  channel: "latest",
                  mode: "propose",
                  supported: true,
                  available: null,
                  phase: "idle",
                  message: null,
                  outcome: null,
                })
              : Response.json({ ok: true }),
          ),
        );
      });
      const managed = (command: UpgradeCommand) =>
        upgrade(directory, command).pipe(Effect.provideService(HttpClient.HttpClient, server));
      const refusal =
        "2.0.0 is older than the installed 2.1.0-next.1. To go back, restore a backup. https://docs.usine.dev/guides/restore-instance-state/";
      const older = requested("2.0.0");
      const waiting = LifecycleOptions.make({ ...options, wait: true });

      for (const command of [older, UpgradeCommand.make({ ...older, options: waiting })]) {
        const refused = yield* managed(command).pipe(Effect.flip);
        assert(refused._tag === "UpgradeError");
        assert.strictEqual(failureMessage(refused), refusal);
      }
      const check = yield* printed(managed(UpgradeCommand.make({ ...older, check: true })));
      assert.strictEqual(check.split("\n").at(-1), refusal);
      const skipped = yield* printed(managed(implicit));
      assert.strictEqual(skipped.split("\n").at(-1), "The server is up to date.");
      assert.deepEqual(posts, []);

      yield* managed(requested("2.1.0"));
      yield* managed(requested("2.1.0-next.1"));
      assert.deepEqual(posts, [
        '{"timing":"now","version":"2.1.0"}',
        '{"timing":"now","version":"2.1.0-next.1"}',
      ]);
    }).pipe(Effect.provide(services)),
  );

  it.live("says how to upgrade a global install when a stopped instance has no package.json", () =>
    Effect.gen(function* () {
      const directory = instanceFolder();

      const refused = yield* upgrade(directory, implicit).pipe(Effect.flip);

      assert(refused._tag === "EnginePinError");
      assert.include(
        failureMessage(refused),
        "To upgrade a global install, run npm install --global @usine/server@<version>.",
      );
    }).pipe(Effect.provide(services)),
  );

  it.live(
    "reports a version that the registry doesn't have, and a command that exits non-zero",
    () =>
      Effect.gen(function* () {
        const directory = mkdtempSync(join(sqliteTempDirectory(), "usine-upgrade-"));
        folders.push(directory);
        const actual1 = yield* resolveVersion(directory, "@usine/server", "latest").pipe(
          Effect.provide(services),
        );
        assert.strictEqual(actual1, "2.0.0");
        const missing = yield* resolveVersion(directory, "@usine/server", "9.9.9").pipe(
          Effect.flip,
          Effect.provide(services),
        );
        assert.instanceOf(missing, PackageLookupError);
        assert.strictEqual(missing.reason, "no published version matches");
        const failed = yield* runCommand(
          process.execPath,
          ["-e", "process.exit(2)"],
          directory,
          "10 seconds",
        ).pipe(Effect.flip, Effect.provide(services));
        assert.instanceOf(failed, CommandError);
        assert.match(failed.reason, /^exited with status 2/u);
      }),
  );
});

it.live("authenticates system upgrade checks and requests with the local admin-token file", () =>
  Effect.gen(function* () {
    const directory = instanceFolder();
    mkdirSync(join(directory, ".usine"));
    const token = "u".repeat(43);
    writeFileSync(join(directory, ".usine", "admin-token"), token, { mode: 0o600 });
    const requests: Array<string> = [];
    const bodies: Array<string> = [];
    const client = HttpClient.make((request) => {
      if (request.headers.authorization !== `Bearer ${token}`)
        return Effect.succeed(
          HttpClientResponse.fromWeb(request, new Response(null, { status: 401 })),
        );
      requests.push(`${request.method} ${new URL(request.url).pathname}`);
      if (request.body._tag === "Uint8Array")
        bodies.push(new TextDecoder().decode(request.body.body));
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          request.method === "GET"
            ? Response.json({
                running: "1.0.0",
                channel: "latest",
                mode: "propose",
                supported: true,
                available: "2.0.0",
                phase: "idle",
                message: null,
                outcome: null,
              })
            : Response.json({ ok: true }),
        ),
      );
    });
    yield* Effect.gen(function* () {
      const record = InstanceRecord.make({
        pid: ProcessId.make(process.pid),
        version: "1.0.0",
        startedAt: yield* DateTime.now,
        launch: InstanceLaunch.make({
          node: process.execPath,
          nodeOptions: [],
          script: FIXTURE,
          port: Port.make(8080),
          logLevel: "Info",
          allowVolatileInstance: false,
        }),
      });
      yield* requestSystemUpgrade(
        directory,
        record,
        UpgradeCommand.make({ ...implicit, check: true }),
      );
      assert.deepEqual(requests, ["GET /api/upgrade"]);
      yield* requestSystemUpgrade(directory, record, implicit);
      assert.deepEqual(requests, ["GET /api/upgrade", "GET /api/upgrade", "POST /api/upgrade"]);
      const waiting = LifecycleOptions.make({ timeout: Option.none(), wait: true });
      yield* requestSystemUpgrade(
        directory,
        record,
        UpgradeCommand.make({ ...implicit, options: waiting }),
      );
      assert.deepEqual(bodies, [
        '{"timing":"now","version":"2.0.0"}',
        '{"timing":"idle","version":"2.0.0"}',
      ]);
      rmSync(join(directory, ".usine", "admin-token"));
      const refused = yield* requestSystemUpgrade(directory, record, implicit).pipe(Effect.flip);
      assert.include(refused.message, "admin token");
      assert.lengthOf(requests, 5);
    }).pipe(Effect.provideService(HttpClient.HttpClient, client), Effect.provide(services));
  }),
);
