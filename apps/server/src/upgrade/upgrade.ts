import semver from "semver";
import { instanceUpgradeChannel } from "./channel.ts";
import { requestSystemUpgrade } from "./client.ts";
import { UpgradeError } from "./control.ts";
import { olderVersionRefusal } from "./older.ts";
import type { InstanceDirectory } from "@usine/core/instance";
import { ReleaseVersion } from "@usine/core/upgrade";
import {
  type Brand,
  Console,
  DateTime,
  Duration,
  Effect,
  FileSystem,
  Option,
  Path,
  Schema,
} from "effect";
import { backup, storeBackupName } from "../backup.ts";
import type { UpgradeCommand } from "../cli.ts";
import { runCommand, runInTerminal } from "../command.ts";
import { startAgain, startedMessage } from "../detach.ts";
import {
  type InstanceManifest,
  InstanceManifestError,
  PackageManager,
  SERVER_PACKAGE,
  bumpPins,
  compareVersions,
  installedEntryPoint,
  installedInInstance,
  parseManifest,
  readManifest,
  realPathOrSelf,
  serverPin,
} from "../instance/manifest.ts";
import { InstanceLaunch, type InstanceRecord, instanceFiles } from "../instance/record.ts";
import { probeInstance } from "../instance/state.ts";
import { ServiceUnit, supervisingService } from "../instance/service.ts";
import { CONTRACT_PACKAGE } from "../plugins/loader.ts";
import { PackageLookupError, dependenciesOf, resolveVersion } from "../registry.ts";
import { planPlugins, pluginLines, refuseIncompatiblePlugins } from "./plugins.ts";
import {
  UnrecordedInstanceError,
  refuseMissingEnvironment,
  startTimeout,
  stopProcess,
} from "../stop.ts";

const GIT_TIMEOUT = "30 seconds";

/** Settings that `pnpm install` can edit, such as the release-age exclusions of pnpm 12. */
const PNPM_WORKSPACE = "pnpm-workspace.yaml";

/** The running engine isn't installed in the instance's `node_modules`, so no pin selects it. */
export class EngineOutsideInstanceError extends Schema.TaggedError<
  EngineOutsideInstanceError,
  Brand.Brand<"@usine/server/upgrade/upgrade/EngineOutsideInstanceError">
>("@usine/server/EngineOutsideInstanceError")("EngineOutsideInstanceError", {
  script: Schema.String,
  version: Schema.String,
  /** Whether the entry point is in a `node_modules` folder, as with a global install. */
  packaged: Schema.Boolean,
}) {}

/** The instance's `package.json` is absent or doesn't pin `@usine/server` to a registry version. */
export class EnginePinError extends Schema.TaggedError<
  EnginePinError,
  Brand.Brand<"@usine/server/upgrade/upgrade/EnginePinError">
>("@usine/server/EnginePinError")("EnginePinError", {
  path: Schema.String,
  missing: Schema.Boolean,
  /** The local spec, such as `link:../usine/apps/server`, if `@usine/server` has one. */
  linked: Schema.Option(Schema.String),
}) {}

/** A file that `usine upgrade` reads or writes couldn't be accessed. */
export class UpgradeFileError extends Schema.TaggedError<
  UpgradeFileError,
  Brand.Brand<"@usine/server/upgrade/upgrade/UpgradeFileError">
>("@usine/server/UpgradeFileError")("UpgradeFileError", {
  path: Schema.String,
  reason: Schema.String,
}) {}

/**
 * `usine upgrade` failed after it changed the pin. `install` restored the pin, `start` left the
 * instance stopped, `listen` left a new process that doesn't answer, and `version` left a process
 * that runs another version than `target`.
 */
export class UpgradeFailedError extends Schema.TaggedError<
  UpgradeFailedError,
  Brand.Brand<"@usine/server/upgrade/upgrade/UpgradeFailedError">
>("@usine/server/UpgradeFailedError")("UpgradeFailedError", {
  stage: Schema.Literals(["install", "start", "listen", "version"]),
  reason: Schema.String,
  previous: Schema.String,
  target: Schema.String,
  packageManager: PackageManager,
  /** The runtime store copy, if the instance had a runtime store. */
  backup: Schema.Option(Schema.String),
  /** The commit of the pin change, if `usine upgrade` made one. */
  commit: Schema.Option(Schema.String),
  /** The last lines of `.usine/usine.log`, for a failed start. */
  tail: Schema.String,
  /** The service that supervises the instance and captures its output. */
  unit: Schema.Option(ServiceUnit),
}) {}

/**
 * The install after a change of the plugin `overrides` failed. `package.json` and the lockfiles
 * are back as they were.
 */
export class OverridesInstallError extends Schema.TaggedError<
  OverridesInstallError,
  Brand.Brand<"@usine/server/upgrade/upgrade/OverridesInstallError">
>("@usine/server/OverridesInstallError")("OverridesInstallError", {
  reason: Schema.String,
  packageManager: PackageManager,
}) {}

/**
 * Returns the versions for the pins that move with the server: the server's own, and that of each
 * package that the release depends on. Another pin, such as a plugin's, keeps its version.
 */
const targetVersions = Effect.fn("Cli.upgradeTargets")(function* (
  directory: InstanceDirectory,
  manifest: InstanceManifest,
  target: string,
) {
  const serverDependencies = yield* dependenciesOf(directory, SERVER_PACKAGE, target);
  const versions = new Map<string, string>([[SERVER_PACKAGE, target]]);
  for (const { name } of manifest.pins) {
    const spec = serverDependencies[name];
    if (name === SERVER_PACKAGE || spec === undefined) continue;
    const resolvedVersion = yield* resolveVersion(directory, name, spec);
    versions.set(name, resolvedVersion);
  }
  return versions;
});

/** Commits `paths` alone and returns the short commit hash. */
const commitPin = Effect.fn("Cli.commitPin")(function* (
  directory: InstanceDirectory,
  paths: ReadonlyArray<string>,
  message: string,
) {
  yield* runCommand("git", ["add", "--", ...paths], directory, GIT_TIMEOUT);
  yield* runCommand(
    "git",
    ["commit", "--quiet", "-m", message, "--", ...paths],
    directory,
    GIT_TIMEOUT,
  );
  const { stdout } = yield* runCommand(
    "git",
    ["rev-parse", "--short", "HEAD"],
    directory,
    GIT_TIMEOUT,
  );
  return stdout.trim();
});

/** Returns the text of the instance's `pnpm-workspace.yaml`, or `None` if it can't be read. */
const readPnpmWorkspace = Effect.fn("Cli.readPnpmWorkspace")(function* (
  directory: InstanceDirectory,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(directory, PNPM_WORKSPACE);
  return yield* fileSystem.readFileString(file).pipe(
    Effect.tapError((error) =>
      error.reason._tag === "NotFound"
        ? Effect.void
        : Effect.logWarning("Could not read the pnpm settings of the instance", {
            path: file,
            message: error.message,
          }),
    ),
    Effect.option,
  );
});

/**
 * Reads the files that an install can change, as they are now. `restore` writes `package.json` and
 * the lockfiles back; it logs a file that it can't write, and doesn't fail. `changedPaths` returns
 * the paths to commit after the install: `package.json`, the lockfiles, and `pnpm-workspace.yaml`
 * if its text changed.
 */
const installFiles = Effect.fn("Cli.installFiles")(function* (
  directory: InstanceDirectory,
  manifest: InstanceManifest,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const lockfiles = yield* Effect.forEach(manifest.lockfiles, (file) => {
    const lockfilePath = path.join(directory, file);
    return fileSystem.readFileString(lockfilePath).pipe(
      Effect.mapBoth({
        onSuccess: (text) => [lockfilePath, text] as const,
        onFailure: (error) => UpgradeFileError.make({ path: lockfilePath, reason: error.message }),
      }),
    );
  });
  const workspace = yield* readPnpmWorkspace(directory);
  const restore = Effect.forEach(
    [[manifest.path, manifest.text] as const, ...lockfiles],
    ([file, text]) =>
      fileSystem.writeFileString(file, text).pipe(
        Effect.tapError((error) =>
          Effect.logError("Could not restore a file after a failed install", {
            path: file,
            message: error.message,
          }),
        ),
        Effect.ignore,
      ),
    { discard: true },
  );
  const changedPaths = Effect.gen(function* () {
    const installed = yield* readManifest(directory);
    const installedWorkspace = yield* readPnpmWorkspace(directory);
    const workspaceChanged =
      Option.isSome(installedWorkspace) &&
      installedWorkspace.value !== Option.getOrUndefined(workspace);
    return [
      "package.json",
      ...Option.match(installed, { onNone: () => [], onSome: ({ lockfiles: present }) => present }),
      ...(workspaceChanged ? [PNPM_WORKSPACE] : []),
    ];
  });
  return { restore, changedPaths };
});

/**
 * Writes `text`, the instance's `package.json` with new plugin `overrides` entries, installs, and
 * commits the change, while the pin stays where it is. Restores `package.json` and the lockfiles
 * when the install fails.
 */
const updateOverrides = Effect.fn("Cli.updatePluginOverrides")(function* (
  directory: InstanceDirectory,
  manifest: InstanceManifest,
  text: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const { restore, changedPaths } = yield* installFiles(directory, manifest);
  yield* Effect.logInfo("Updating the plugin overrides of the instance", {
    packageManager: manifest.packageManager,
  });
  yield* fileSystem
    .writeFileString(manifest.path, text)
    .pipe(
      Effect.mapError((error) =>
        UpgradeFileError.make({ path: manifest.path, reason: error.message }),
      ),
    );
  yield* runInTerminal(manifest.packageManager, ["install"], directory).pipe(
    Effect.catchTag("CommandError", (error) =>
      restore.pipe(
        Effect.andThen(
          Effect.fail(
            OverridesInstallError.make({
              reason: `${error.command} ${error.reason}`,
              packageManager: manifest.packageManager,
            }),
          ),
        ),
      ),
    ),
  );
  const paths = yield* changedPaths;
  yield* commitPin(
    directory,
    paths,
    `Update the ${CONTRACT_PACKAGE} overrides of the plugins`,
  ).pipe(
    Effect.flatMap((commit) => Console.log(`Committed the overrides change as ${commit}.`)),
    Effect.catchTag("CommandError", (error) =>
      Console.log(
        `Could not commit the overrides change (${error.command} ${error.reason}). Commit ${paths.join(", ")} yourself.`,
      ),
    ),
  );
});

/** Prints the lines of `--check`. */
const printLines = (lines: ReadonlyArray<string>) =>
  Effect.forEach(lines, (line) => Console.log(line), { discard: true });

/** Returns the release that an exact `spec` names, or `None` for a range or a tag. */
const exactRelease = (spec: string): Option.Option<ReleaseVersion> =>
  Schema.decodeOption(ReleaseVersion)(spec).pipe(
    // `semver.valid` also accepts a leading `v`, but drops the build metadata.
    Option.orElse(() => Schema.decodeUnknownOption(ReleaseVersion)(semver.valid(spec))),
  );

const InstalledPackage = Schema.fromJsonString(Schema.Struct({ version: ReleaseVersion }));

/**
 * Returns the release of `@usine/server` in the instance's own `node_modules`, which can differ from
 * the pin until the next install. `None` if no release is installed there. Fails if the installed
 * `package.json` can't be read or parsed.
 */
const installedRelease = Effect.fn("Cli.installedRelease")(function* (
  directory: InstanceDirectory,
) {
  yield* Effect.annotateCurrentSpan({ instanceDirectory: directory });
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // Not `require.resolve`, which also searches the parent folders and NODE_PATH.
  const file = path.join(directory, "node_modules", SERVER_PACKAGE, "package.json");
  const failure = (error: { readonly message: string }) =>
    InstanceManifestError.make({ path: file, reason: error.message });
  const text = yield* fileSystem.readFileString(file).pipe(
    Effect.asSome,
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () =>
        Effect.logInfo("No release is installed in the instance", { path: file }).pipe(
          Effect.as(Option.none<string>()),
        ),
    ),
    Effect.mapError(failure),
  );
  if (Option.isNone(text)) return Option.none<ReleaseVersion>();
  const { version } = yield* Schema.decodeEffect(InstalledPackage)(text.value).pipe(
    Effect.mapError(failure),
  );
  return Option.some(version);
});

/** Resolves `spec` to a release of `@usine/server` on the registry. */
const resolveRelease = Effect.fn("Cli.resolveRelease")(function* (
  directory: InstanceDirectory,
  spec: string,
) {
  yield* Effect.annotateCurrentSpan({ instanceDirectory: directory, spec });
  const version = yield* resolveVersion(directory, SERVER_PACKAGE, spec);
  return yield* Schema.decodeEffect(ReleaseVersion)(version).pipe(
    Effect.mapError(() =>
      PackageLookupError.make({
        packageName: SERVER_PACKAGE,
        spec,
        reason: `${version} is not a release version`,
      }),
    ),
  );
});

/**
 * Returns why the `channel` release `target` is skipped: it is older than the release that the pin
 * `previous` names exactly, or than the installed release. `None` if it's older than neither.
 */
const olderChannelRelease = (
  channel: string,
  target: ReleaseVersion,
  previous: string,
  pinned: Option.Option<ReleaseVersion>,
  installed: Option.Option<ReleaseVersion>,
): Option.Option<string> => {
  const older = (release: ReleaseVersion) => compareVersions(target, release) < 0;
  return Option.filter(pinned, older).pipe(
    Option.map(() => `pinned ${previous}`),
    Option.orElse(() =>
      Option.map(Option.filter(installed, older), (release) => `installed ${release}`),
    ),
    Option.map((newer) => `The ${channel} release, ${target}, is older than the ${newer}.`),
  );
};

const targetLabel = (command: UpgradeCommand, spec: string) =>
  (Option.isSome(command.version) ? "requested" : spec).padEnd(10);

const runningLine = (record: InstanceRecord, from: string) =>
  `running   ${SERVER_PACKAGE} ${record.version}${from}`;

/**
 * Updates the instance's pins of `@usine/server` and its dependencies to the requested release or
 * the configured channel. Refuses a requested release that is older than the installed one, and skips
 * an older channel release. Refuses when a plugin doesn't accept the release's `@usine/plugin`.
 * Writes the `overrides` entries of the plugins that an adapter serves, also when
 * the pin is already at the release. Stops the instance, backs up the stores to
 * `.usine/backups/`, installs with the instance's package manager, commits the pin change, and starts the
 * instance again if it was running. Fails if the instance then runs another version.
 */
export const upgrade = Effect.fn("Cli.upgrade")(function* (
  directory: InstanceDirectory,
  command: UpgradeCommand,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const files = instanceFiles(directory);
  const fileError = (path: string) => (error: { readonly message: string }) =>
    UpgradeFileError.make({ path, reason: error.message });
  const state = yield* probeInstance(directory);
  if (state._tag === "Unrecorded") {
    return yield* UnrecordedInstanceError.make({ command: "upgrade", directory, pid: state.pid });
  }
  const running: Option.Option<InstanceRecord> =
    state._tag === "Running" ? Option.some(state.record) : Option.none();
  yield* Effect.annotateCurrentSpan({ instanceDirectory: directory });

  // Only a running engine shows where it runs from. A stopped one is whatever the pin installs.
  if (Option.isSome(running)) {
    const script = running.value.launch.script;
    const instancePath = yield* realPathOrSelf(directory);
    const scriptPath = yield* realPathOrSelf(script);
    if (!installedInInstance(instancePath, scriptPath)) {
      const unit = yield* supervisingService(running.value);
      if (
        Option.isSome(unit) &&
        (yield* realPathOrSelf(script)).endsWith("/lib/node_modules/@usine/server/dist/main.js")
      ) {
        return yield* requestSystemUpgrade(directory, running.value, command);
      }
      if (!command.check) {
        return yield* EngineOutsideInstanceError.make({
          script,
          version: running.value.version,
          packaged: scriptPath.includes(`${path.sep}node_modules${path.sep}`),
        });
      }

      const spec = Option.getOrElse(command.version, () => "latest");
      return yield* printLines([
        runningLine(running.value, ` from ${script}`),
        `${targetLabel(command, spec)}${yield* resolveVersion(directory, SERVER_PACKAGE, spec)}`,
        "The engine runs from outside the instance's node_modules, so usine upgrade doesn't change it.",
      ]);
    }
  }

  const manifestPath = path.join(directory, "package.json");
  const manifest = yield* readManifest(directory);
  if (Option.isNone(manifest)) {
    return yield* EnginePinError.make({ path: manifestPath, missing: true, linked: Option.none() });
  }
  const pin = serverPin(manifest.value);
  if (Option.isNone(pin)) {
    return yield* EnginePinError.make({
      path: manifestPath,
      missing: false,
      linked: manifest.value.linkedServer,
    });
  }
  const spec = Option.isSome(command.version)
    ? command.version.value
    : yield* instanceUpgradeChannel(directory);
  yield* Effect.annotateCurrentSpan({ spec });
  const previous = pin.value.spec;
  const target = yield* resolveRelease(directory, spec);
  const pinned = exactRelease(previous);
  const installed = yield* installedRelease(directory).pipe(
    Effect.map(Option.orElse(() => pinned)),
  );
  if (Option.isNone(installed)) {
    yield* Effect.logWarning("Could not find the installed release to compare with the target", {
      directory,
      spec,
      target,
      previous,
    });
  }
  const requested = Option.isSome(command.version);
  const older = requested
    ? Option.flatMap(installed, (release) => olderVersionRefusal(target, release))
    : olderChannelRelease(spec, target, previous, pinned, installed);
  if (Option.isSome(older)) {
    yield* Effect.logInfo(
      requested ? "Refusing an older requested release" : "Skipping an older channel release",
      { directory, spec, target, previous, installed: Option.getOrUndefined(installed) },
    );
    if (!command.check) {
      if (requested) return yield* UpgradeError.make({ message: older.value });
      return yield* Console.log(older.value);
    }
  }

  const plugins = yield* planPlugins(
    directory,
    target,
    manifest.value.path,
    manifest.value.text,
  ).pipe(
    Effect.catchTag("PlatformError", (error) =>
      Effect.fail(UpgradeFileError.make({ path: directory, reason: error.message })),
    ),
  );
  if (command.check) {
    yield* printLines([
      ...Option.toArray(Option.map(running, (record) => runningLine(record, ""))),
      `pinned    ${previous} in package.json`,
      `${targetLabel(command, spec)}${target}`,
      ...pluginLines(plugins),
    ]);
    if (Option.isSome(older)) return yield* Console.log(older.value);
    if (previous === target) return yield* Console.log("The pin is up to date.");
    if (yield* Effect.isFailure(refuseIncompatiblePlugins(target, plugins))) return;
    return yield* Console.log(
      `Run usine upgrade${Option.isSome(command.version) ? ` ${spec}` : ""} to move the pin to ${target}.`,
    );
  }
  yield* refuseIncompatiblePlugins(target, plugins);
  if (previous === target) {
    const changed = plugins.text !== manifest.value.text;
    if (changed) {
      yield* updateOverrides(directory, manifest.value, plugins.text);
      yield* printLines(pluginLines(plugins));
    }
    yield* Console.log(`${SERVER_PACKAGE} is already pinned to ${target}.`);
    if (Option.isSome(running) && running.value.version !== target) {
      yield* Console.log(
        `The running engine is ${running.value.version}. Run usine restart to start ${target}.`,
      );
    } else if (Option.isSome(running) && changed) {
      yield* Console.log("Run usine restart to load the plugins as they are now installed.");
    }
    return;
  }
  const versions = yield* targetVersions(directory, manifest.value, target);
  const { restore, changedPaths } = yield* installFiles(directory, manifest.value);
  const bumped = bumpPins(plugins.text, manifest.value.pins, versions);
  const rewritten = yield* parseManifest(manifest.value.path, bumped, manifest.value.lockfiles);
  if (!Option.exists(serverPin(rewritten), ({ spec: pinned }) => pinned === target)) {
    return yield* Effect.die(new Error(`Could not rewrite the ${SERVER_PACKAGE} pin`));
  }
  if (Option.isSome(running)) {
    yield* refuseMissingEnvironment("upgrade", running.value.launch.port, directory);
  }
  const unit = Option.isSome(running)
    ? yield* supervisingService(running.value)
    : Option.none<ServiceUnit>();
  yield* Effect.logInfo("Upgrading the engine pin of the instance", {
    from: previous,
    to: target,
    packageManager: manifest.value.packageManager,
  });
  yield* Console.log(`Upgrading ${SERVER_PACKAGE} from ${previous} to ${target}.`);

  const runtimeStore = path.join(files.folder, "runtime.sqlite");
  const hasStore = yield* fileSystem
    .exists(runtimeStore)
    .pipe(Effect.mapError(fileError(runtimeStore)));
  const writer = Option.match(running, {
    onNone: () => previous,
    onSome: ({ version }) => version,
  });
  let backupPath = Option.none<string>();
  if (hasStore) {
    const now = yield* DateTime.now;
    backupPath = Option.some(path.join(files.backups, storeBackupName(now, Option.some(writer))));
  }
  if (Option.isSome(backupPath))
    yield* fileSystem
      .makeDirectory(files.backups, { recursive: true, mode: 0o700 })
      .pipe(Effect.mapError(fileError(files.backups)));
  if (Option.isSome(running)) {
    yield* stopProcess("upgrade", running.value.pid, running, unit, command.options, directory);
  }
  // After the stop, so that going back to the backup loses nothing that the server still wrote.
  if (Option.isSome(backupPath)) {
    yield* backup(directory, backupPath.value).pipe(
      Effect.tapError(() =>
        Option.match(running, {
          onNone: () => Effect.void,
          onSome: ({ launch }) =>
            Console.log("The backup failed. Starting usine again without the upgrade.").pipe(
              Effect.andThen(startAgain(directory, launch, unit, startTimeout(command.options))),
              Effect.flatMap((started) => Console.log(startedMessage(started))),
            ),
        }),
      ),
    );
  } else {
    yield* Console.log("No runtime store to back up: .usine/runtime.sqlite does not exist.");
  }

  const failure = (
    stage: UpgradeFailedError["stage"],
    reason: string,
    commit: Option.Option<string>,
    tail: string,
  ) =>
    UpgradeFailedError.make({
      stage,
      reason,
      previous,
      target,
      packageManager: manifest.value.packageManager,
      backup: backupPath,
      commit,
      tail,
      unit,
    });
  yield* fileSystem
    .writeFileString(manifest.value.path, bumped)
    .pipe(Effect.mapError(fileError(manifest.value.path)));
  yield* runInTerminal(manifest.value.packageManager, ["install"], directory).pipe(
    Effect.catchTag("CommandError", (error) =>
      restore.pipe(
        Effect.andThen(
          Effect.fail(failure("install", `${error.command} ${error.reason}`, Option.none(), "")),
        ),
      ),
    ),
  );

  const paths = yield* changedPaths;
  const commit = yield* commitPin(directory, paths, `Pin ${SERVER_PACKAGE} to ${target}`).pipe(
    Effect.asSome,
    Effect.catchTag("CommandError", (error) =>
      Console.log(
        `Could not commit the pin change (${error.command} ${error.reason}). Commit ${paths.join(", ")} yourself.`,
      ).pipe(Effect.as(Option.none<string>())),
    ),
  );
  if (Option.isSome(commit)) yield* Console.log(`Committed the pin change as ${commit.value}.`);
  yield* printLines(pluginLines(plugins));

  if (Option.isNone(running)) {
    yield* Console.log(
      `${SERVER_PACKAGE} is now ${target}. usine wasn't running, so start it with usine up --detach.`,
    );
    return;
  }
  // pnpm can start the engine from a store path that names its version, which an install leaves in
  // place, so the recorded script can still be the previous engine.
  const launch = InstanceLaunch.make({
    ...running.value.launch,
    script: installedEntryPoint(directory),
  });
  const started = yield* startAgain(directory, launch, unit, startTimeout(command.options)).pipe(
    Effect.catchTags({
      DetachedStartError: (error) =>
        Effect.fail(
          error.outcome === "exited"
            ? failure(
                "start",
                `it exited (${Option.getOrElse(error.exit, () => "unknown")}) before it listened`,
                commit,
                error.tail,
              )
            : failure(
                "listen",
                `it didn't answer on port ${error.port}, and wrote nothing to its log for ${Duration.format(error.timeout)}`,
                commit,
                error.tail,
              ),
        ),
      ServiceStartError: (error) =>
        Effect.fail(
          error.outcome === "failed"
            ? failure("start", `${error.unit} was ${error.state} before it listened`, commit, "")
            : failure(
                "listen",
                `it didn't answer within ${Duration.format(error.timeout)}`,
                commit,
                "",
              ),
        ),
    }),
  );
  const { version, script } = started;
  if (Option.isNone(version)) {
    yield* Effect.logWarning("Could not check the version of the started engine", {
      pid: started.pid,
      script,
      target,
    });
  } else if (version.value !== target) {
    yield* Effect.logWarning("The started engine isn't the upgrade's target", {
      version: version.value,
      target,
      script,
    });
    return yield* failure(
      "version",
      `the instance runs ${version.value} from ${script}`,
      commit,
      "",
    );
  }
  yield* Console.log(startedMessage(started));
});
