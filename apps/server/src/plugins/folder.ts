import { createRequire } from "node:module";
import { PluginPackageName } from "@usine/config/plugin";
import { PluginName } from "@usine/core/plugin";
import { hostServicePackages } from "@usine/orchestrator/runtime";
import {
  type Brand,
  DateTime,
  Duration,
  Effect,
  Exit,
  FileSystem,
  Option,
  Path,
  type PlatformError,
  Ref,
  Schema,
  SchemaGetter,
  type Scope,
} from "effect";
import type { ChildProcessSpawner } from "effect/process";
import { captureCommand, type CommandError, runCommand } from "../command.ts";
import { installedVersion, pluginsFolder, realPackage, sharedPackages } from "./loader.ts";
import { serverModule } from "./plugins.ts";

const INSTALL_TIMEOUT = "15 minutes";
const COPY_TIMEOUT = "5 minutes";

/** Holds one folder for each install. `node_modules` links to the one of the current install. */
const INSTALLS = ".installs";

/** Holds a `package.json` for each shared package, so that npm resolves it to the server's version. */
const SHARED = ".shared";

/** An install that isn't the current one and is newer than this can still be in progress. */
const IN_PROGRESS = Duration.hours(1);

/** A file of the instance's `plugins` folder couldn't be read or written. */
export class PluginsFolderError extends Schema.TaggedError<
  PluginsFolderError,
  Brand.Brand<"@usine/server/plugins/folder/PluginsFolderError">
>("@usine/server/PluginsFolderError")("PluginsFolderError", {
  path: Schema.String,
  reason: Schema.String,
}) {}

/** npm couldn't install or remove a package. */
export class NpmError extends Schema.TaggedError<
  NpmError,
  Brand.Brand<"@usine/server/plugins/folder/NpmError">
>("@usine/server/NpmError")("NpmError", { reason: Schema.String }) {}

/** The `package.json` of the `plugins` folder, which usine and npm write. */
const PluginsManifest = Schema.StructWithRest(
  Schema.Struct({
    private: Schema.Literal(true),
    dependencies: Schema.Record(PluginPackageName, Schema.String).pipe(
      Schema.withDecodingDefaultKey(Effect.succeed({})),
    ),
    /** The packages whose install scripts npm runs, from npm 12. */
    allowScripts: Schema.Record(Schema.String, Schema.Boolean).pipe(
      Schema.withDecodingDefaultKey(Effect.succeed({})),
    ),
    /** The name of the plugin that each package holds, which its manifest gives. */
    usine: Schema.Struct({ plugins: Schema.Record(PluginPackageName, PluginName) }),
  }),
  // npm's other fields, such as `overrides`, which a change keeps.
  [Schema.Record(Schema.String, Schema.Json)],
);
export type PluginsManifest = typeof PluginsManifest.Type;

const PluginsManifestText = Schema.String.pipe(
  Schema.decodeTo(Schema.Json, {
    decode: SchemaGetter.parseJson(),
    encode: SchemaGetter.stringifyJson({ space: 2 }),
  }),
  Schema.decodeTo(PluginsManifest),
);

const emptyManifest: PluginsManifest = {
  private: true,
  dependencies: {},
  allowScripts: {},
  usine: { plugins: {} },
};

const isShared = (spec: string) => spec.startsWith(`file:${SHARED}/`);

/** Returns the dependencies of `manifest` that are plugins, with their specs. */
export const pluginDependencies = (manifest: PluginsManifest): Readonly<Record<string, string>> =>
  Object.fromEntries(Object.entries(manifest.dependencies).filter(([, spec]) => !isShared(spec)));

/** Returns the `allowScripts` of `manifest` without those of sources that it no longer lists. */
const scriptsOf = ({ allowScripts, dependencies }: PluginsManifest) => {
  const sources = new Set(
    Object.entries(dependencies).flatMap(([name, spec]) => [name, spec.split("#")[0]]),
  );
  return Object.fromEntries(Object.entries(allowScripts).filter(([key]) => sources.has(key)));
};

const folderError = (path: string) => (error: { readonly message: string }) =>
  PluginsFolderError.make({ path, reason: error.message });

const readText = Effect.fn("PluginsFolder.readText")(function* (path: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.readFileString(path).pipe(
    Effect.asSome,
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeedNone,
    ),
    Effect.mapError(folderError(path)),
  );
});

const parseManifest = (path: string, text: string) =>
  Schema.decodeEffect(PluginsManifestText)(text, { onExcessProperty: "error" }).pipe(
    Effect.mapError(folderError(path)),
  );

/** Reads the `package.json` of the `plugins` folder of `directory`, or an empty one. */
export const readPluginsManifest = Effect.fn("PluginsFolder.readManifest")(function* (
  directory: string,
) {
  const path = yield* Path.Path;
  const file = path.join(pluginsFolder(directory), "package.json");
  const text = yield* readText(file);
  return Option.isNone(text) ? emptyManifest : yield* parseManifest(file, text.value);
});

/** A label of npm's own before the text of a line, such as `notarget` or `E404`. */
const NPM_LABEL = /^(?:[a-z]+|E?\d+) (?=[A-Z'])/u;

/** Returns why npm failed: the first lines of its output that say it, without npm's labels. */
export const npmReason = (stderr: string, exitCode: number): string => {
  const [first, second] = stderr.split("\n").flatMap((line) => {
    if (!/^npm (?:error|ERR!) /u.test(line)) return [];
    // npm prints the output of an npm that it runs for a Git repository after its own prefix.
    const text = line.replace(/^(?:npm (?:error|ERR!) ?)+/u, "").trim();
    return text === "" ||
      /^(?:npm warn|command|code|errno|syscall|path|dest|A complete log)\b/u.test(text)
      ? []
      : [text.replace(NPM_LABEL, "")];
  });
  if (first === undefined) return `npm exited with status ${exitCode}`;
  return second === undefined ? first : `${first.replace(/[.:]$/u, "")}: ${second}`;
};

/**
 * The options of each npm command in the `plugins` folder. usine gives the plugins the server's
 * copies of their peers, so npm installs no peer. npm 12 takes a Git repository only with
 * `--allow-git`.
 */
const NPM_OPTIONS = [
  "--save-prod",
  "--save-exact",
  "--package-lock",
  "--legacy-peer-deps",
  "--install-links=false",
  "--allow-git=root",
  "--no-audit",
  "--no-fund",
  "--no-update-notifier",
];

const npm = Effect.fn("PluginsFolder.npm")(function* (
  folder: string,
  command: "install" | "uninstall",
  ...targets: ReadonlyArray<string>
) {
  yield* Effect.annotateCurrentSpan({ command, targets });
  const { exitCode, stderr } = yield* captureCommand(
    "npm",
    [command, ...NPM_OPTIONS, "--", ...targets],
    folder,
    INSTALL_TIMEOUT,
  ).pipe(Effect.mapError(({ reason }) => NpmError.make({ reason })));
  if (exitCode === 0) return;
  const reason = npmReason(stderr, exitCode);
  yield* Effect.logWarning("npm failed in the plugins folder", { command, targets, reason });
  return yield* NpmError.make({ reason });
});

const InvalidArgument = Schema.Struct({ code: Schema.Literal("EINVAL") });

/** Returns where the link at `file` leads, or `None` when it is missing or isn't a link. */
const linkTarget = Effect.fn("PluginsFolder.linkTarget")(function* (file: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.readLink(file).pipe(
    Effect.asSome,
    Effect.catchIf(
      // Reading a file or a folder as a link fails with EINVAL.
      ({ reason }) => reason._tag === "NotFound" || Schema.is(InvalidArgument)(reason.cause),
      () => Effect.succeedNone,
    ),
  );
});

/**
 * Makes `modules` resolve each package that plugins share with the server to the server's copy,
 * and returns the names that it linked again.
 */
const linkShared = Effect.fn("PluginsFolder.linkShared")(function* (modules: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const serverRequire = createRequire(serverModule);
  const linked: Array<string> = [];
  for (const name of sharedPackages(hostServicePackages)) {
    const target = realPackage(serverRequire, name);
    if (Option.isNone(target)) {
      yield* Effect.logInfo("The server doesn't have a package that plugins share; not linked", {
        package: name,
      });
      continue;
    }
    const link = path.join(modules, name);
    const current = yield* fileSystem.realPath(link).pipe(
      Effect.asSome,
      Effect.catchIf(
        ({ reason }) => reason._tag === "NotFound",
        () => Effect.succeedNone,
      ),
    );
    if (Option.contains(current, target.value)) continue;
    yield* fileSystem.makeDirectory(path.dirname(link), { recursive: true });
    yield* fileSystem.remove(link, { recursive: true, force: true });
    yield* fileSystem.symlink(target.value, link);
    linked.push(name);
  }
  return linked;
});

/** A copy of the installed plugins that npm changes, which replaces them only on `commit`. */
export interface StagedPlugins {
  /** The folder of the copy, with its own `package.json` and `node_modules`. */
  readonly directory: string;
  /** What the `plugins` folder had installed. */
  readonly installed: PluginsManifest;
  /** Installs `spec` with npm, and returns the specs of the plugins then installed, by package. */
  readonly install: (options: {
    readonly spec: string;
    /** What npm 12 needs to name in `allowScripts` to run the package's install scripts. */
    readonly scripts: string;
    /** The installed packages that the install replaces. */
    readonly without: ReadonlyArray<string>;
  }) => Effect.Effect<Readonly<Record<string, string>>, NpmError | PluginsFolderError, Services>;
  /** Installs what the lockfile records, and returns the same as `install`. */
  readonly restore: Effect.Effect<
    Readonly<Record<string, string>>,
    NpmError | PluginsFolderError,
    Services
  >;
  readonly uninstall: (
    packageName: string,
  ) => Effect.Effect<void, NpmError | PluginsFolderError, Services>;
  /**
   * Replaces the installed plugins, whose names are then `names`, by package, and then runs `last`.
   * When either one fails, the `plugins` folder is as it was. Can't be interrupted.
   */
  readonly commit: <E, R>(
    names: Readonly<Record<string, PluginName>>,
    last: Effect.Effect<void, E, R>,
  ) => Effect.Effect<void, PluginsFolderError | E, Services | R>;
}

type Services = FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner;

/** Writes `text` to `file` in one step, so that a reader never gets a part of it. */
const replaceFile = Effect.fn("PluginsFolder.replaceFile")(function* (file: string, text: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  yield* fileSystem.writeFileString(`${file}.new`, text);
  yield* fileSystem.rename(`${file}.new`, file);
});

/** Runs `change`, then `undo` if the scope closes with a failure. */
const undoable = <A, R, R2>(
  change: Effect.Effect<A, PlatformError.PlatformError, R>,
  undo: Effect.Effect<void, PlatformError.PlatformError, R2>,
) =>
  Effect.acquireRelease(change, (_, exit) =>
    Exit.isSuccess(exit)
      ? Effect.void
      : undo.pipe(
          Effect.tapError((error) =>
            Effect.logError("Could not restore the plugins folder", { message: error.message }),
          ),
          Effect.ignore,
        ),
  );

/**
 * Copies the installed plugins of the instance in `directory` for a change. Without a commit, the
 * copy is removed with the scope and the `plugins` folder is as it was. A running server keeps the
 * files that it loaded: a commit leaves the install that it replaces in place, and the next start
 * removes it.
 */
export const stagePlugins: (
  directory: string,
) => Effect.Effect<StagedPlugins, PluginsFolderError, Services | Scope.Scope> = Effect.fn(
  "PluginsFolder.stage",
)(function* (directory: string) {
  yield* Effect.annotateCurrentSpan({ instanceDirectory: directory });
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const plugins = pluginsFolder(directory);
  const inFolder = <A, R>(
    effect: Effect.Effect<A, PlatformError.PlatformError | CommandError, R>,
  ): Effect.Effect<A, PluginsFolderError, R> =>
    Effect.mapError(effect, (error) =>
      PluginsFolderError.make({
        path: plugins,
        reason: error._tag === "CommandError" ? error.reason : error.message,
      }),
    );
  const manifestFile = path.join(plugins, "package.json");
  const lockfile = path.join(plugins, "package-lock.json");
  const modules = path.join(plugins, "node_modules");
  const before = { manifest: yield* readText(manifestFile), lockfile: yield* readText(lockfile) };
  const installed = Option.isNone(before.manifest)
    ? emptyManifest
    : yield* parseManifest(manifestFile, before.manifest.value);

  const committed = yield* Ref.make(false);
  const created = !(yield* inFolder(fileSystem.exists(plugins)));
  const installs = path.join(plugins, INSTALLS);
  const removeIfEmpty = Effect.fnUntraced(function* (folder: string) {
    if ((yield* fileSystem.readDirectory(folder)).length > 0) return;
    yield* fileSystem.remove(folder, { recursive: true });
  });
  const staged = yield* Effect.acquireRelease(
    inFolder(
      fileSystem
        .makeDirectory(installs, { recursive: true })
        .pipe(
          Effect.andThen(fileSystem.makeTempDirectory({ directory: installs, prefix: "install-" })),
        ),
    ),
    (folder) =>
      Effect.gen(function* () {
        if (yield* Ref.get(committed)) return;
        yield* fileSystem.remove(folder, { recursive: true, force: true });
        yield* removeIfEmpty(installs);
        if (created) yield* removeIfEmpty(plugins);
      }).pipe(
        Effect.tapError((error) =>
          Effect.logWarning("Could not remove an unfinished plugin install", {
            folder,
            message: error.message,
          }),
        ),
        Effect.ignore,
      ),
  );

  const stagedManifest = path.join(staged, "package.json");
  const stagedLockfile = path.join(staged, "package-lock.json");
  const stagedModules = path.join(staged, "node_modules");
  const shared = sharedPackages(hostServicePackages);
  const serverRequire = createRequire(serverModule);

  const writeStaged = (manifest: PluginsManifest) =>
    Schema.encodeEffect(PluginsManifestText)(manifest).pipe(
      Effect.orDie,
      Effect.flatMap((text) => inFolder(fileSystem.writeFileString(stagedManifest, `${text}\n`))),
    );
  const readStaged = Effect.gen(function* () {
    const text = yield* inFolder(fileSystem.readFileString(stagedManifest));
    return yield* parseManifest(stagedManifest, text);
  });

  yield* inFolder(
    Effect.gen(function* () {
      // A temporary folder is private to its user, and the server can run as another one.
      yield* fileSystem.chmod(staged, 0o755);
      for (const name of shared) {
        const folder = path.join(staged, SHARED, name);
        const version = Option.getOrElse(installedVersion(serverRequire, name), () => "0.0.0");
        yield* fileSystem.makeDirectory(folder, { recursive: true });
        yield* fileSystem.writeFileString(
          path.join(folder, "package.json"),
          `{ "name": "${name}", "version": "${version}" }\n`,
        );
      }
      if (yield* fileSystem.exists(path.join(plugins, ".npmrc"))) {
        yield* fileSystem.symlink(path.join("..", "..", ".npmrc"), path.join(staged, ".npmrc"));
      }
      if (Option.isSome(before.lockfile)) {
        yield* fileSystem.writeFileString(stagedLockfile, before.lockfile.value);
      }
      if (yield* fileSystem.exists(modules)) {
        // `cp` keeps the relative links between packages, and the times that npm compares.
        const current = yield* fileSystem.realPath(modules);
        yield* runCommand("cp", ["-RPp", current, stagedModules], staged, COPY_TIMEOUT);
        // npm must not follow the links to the server's packages.
        for (const name of shared) {
          yield* fileSystem.remove(path.join(stagedModules, name), {
            recursive: true,
            force: true,
          });
        }
      }
    }),
  );
  yield* writeStaged({
    ...installed,
    dependencies: {
      ...installed.dependencies,
      ...Object.fromEntries(shared.map((name) => [name, `file:${SHARED}/${name}`])),
    },
  });

  const finishInstall = Effect.gen(function* () {
    yield* inFolder(linkShared(stagedModules));
    const written = yield* readStaged;
    return pluginDependencies(written);
  });
  const install: StagedPlugins["install"] = Effect.fn("PluginsFolder.install")(function* ({
    spec,
    scripts,
    without,
  }) {
    // Without this step, npm 12 refuses to replace the commit of a Git package in the lockfile.
    if (without.length > 0) yield* npm(staged, "uninstall", ...without);
    const manifest = yield* readStaged;
    yield* writeStaged({
      ...manifest,
      allowScripts: { ...manifest.allowScripts, [scripts]: true },
    });
    yield* npm(staged, "install", spec);
    return yield* finishInstall;
  });
  const restore = npm(staged, "install").pipe(Effect.andThen(finishInstall));

  const uninstall: StagedPlugins["uninstall"] = Effect.fn("PluginsFolder.uninstall")(
    function* (packageName) {
      yield* npm(staged, "uninstall", packageName);
      yield* inFolder(linkShared(stagedModules));
    },
  );

  /** Makes `node_modules` a link to `target`, in one step. */
  const pointTo = Effect.fnUntraced(function* (target: string) {
    const next = path.join(staged, "link");
    yield* fileSystem.symlink(target, next);
    yield* fileSystem.rename(next, modules);
  });

  /** Puts the staged files and packages in place, and back if the scope closes with a failure. */
  const publish = Effect.gen(function* () {
    const ignore = path.join(plugins, ".gitignore");
    if (!(yield* fileSystem.exists(ignore))) {
      yield* undoable(
        fileSystem.writeFileString(ignore, `${INSTALLS}/\nnode_modules\n`),
        fileSystem.remove(ignore, { force: true }),
      );
    }
    for (const [file, stagedFile, previous] of [
      [lockfile, stagedLockfile, before.lockfile],
      [manifestFile, stagedManifest, before.manifest],
    ] as const) {
      const next = yield* fileSystem.readFileString(stagedFile);
      yield* undoable(
        replaceFile(file, next),
        Option.match(previous, {
          onNone: () => fileSystem.remove(file, { force: true }),
          onSome: (text) => replaceFile(file, text),
        }),
      );
    }
    const link = yield* linkTarget(modules);
    if (Option.isNone(link) && (yield* fileSystem.exists(modules))) {
      const replaced = path.join(staged, "replaced_modules");
      yield* undoable(fileSystem.rename(modules, replaced), fileSystem.rename(replaced, modules));
    }
    yield* undoable(
      pointTo(path.join(INSTALLS, path.basename(staged), "node_modules")),
      Option.match(link, { onNone: () => fileSystem.remove(modules), onSome: pointTo }),
    );
  });

  const commit: StagedPlugins["commit"] = Effect.fn("PluginsFolder.commit")(function* (
    names,
    last,
  ) {
    const current = yield* readText(manifestFile);
    if (Option.getOrNull(current) !== Option.getOrNull(before.manifest)) {
      return yield* PluginsFolderError.make({
        path: manifestFile,
        reason: "another command changed it",
      });
    }
    const manifest = yield* readStaged;
    yield* writeStaged({
      ...manifest,
      allowScripts: scriptsOf(manifest),
      usine: { plugins: names },
    });
    yield* inFolder(publish).pipe(Effect.andThen(last), Effect.scoped);
    yield* Ref.set(committed, true);
    yield* Effect.logInfo("Installed the plugins", { install: staged, plugins: names });
  }, Effect.uninterruptible);

  return { directory: staged, installed, install, restore, uninstall, commit };
});

/** Removes the installs of `plugins` that no start uses and that aren't in progress. */
const removeOldInstalls = Effect.fn("PluginsFolder.removeOldInstalls")(function* (plugins: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const installs = path.join(plugins, INSTALLS);
  if (!(yield* fileSystem.exists(installs))) return;
  const modules = path.join(plugins, "node_modules");
  if (!(yield* fileSystem.exists(modules))) return;
  const current = yield* fileSystem.realPath(modules);
  const now = yield* DateTime.now;
  for (const name of yield* fileSystem.readDirectory(installs)) {
    const folder = path.join(installs, name);
    if (path.dirname(current) === (yield* fileSystem.realPath(folder))) continue;
    const { mtime } = yield* fileSystem.stat(folder);
    const age = Option.match(mtime, {
      onNone: () => Infinity,
      onSome: (modified) => DateTime.toEpochMillis(now) - modified.getTime(),
    });
    if (age < Duration.toMillis(IN_PROGRESS)) {
      yield* Effect.logInfo("Kept a recent plugin install, which can be in progress", { folder });
      continue;
    }
    yield* fileSystem.remove(folder, { recursive: true, force: true });
    yield* Effect.logInfo("Removed a plugin install that was replaced", { folder });
  }
});

/**
 * Makes the installed plugins use the packages of this server, which can have moved since the
 * last start, and removes the installs that were replaced. Call it only while no other server
 * runs in `directory`. A failure is logged: the loader then refuses the plugins that it affects.
 */
export const preparePlugins = Effect.fn("PluginsFolder.prepare")(function* (directory: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const plugins = pluginsFolder(directory);
  const modules = path.join(plugins, "node_modules");
  const logged =
    (message: string) =>
    <R>(effect: Effect.Effect<void, PlatformError.PlatformError, R>) =>
      effect.pipe(
        Effect.tapError((error) => Effect.logError(message, { plugins, message: error.message })),
        Effect.ignore,
      );
  yield* Effect.gen(function* () {
    if (!(yield* fileSystem.exists(path.join(plugins, "package.json")))) return;
    if (!(yield* fileSystem.exists(modules))) return;
    const linked = yield* linkShared(modules);
    if (linked.length > 0) {
      yield* Effect.logInfo("Linked the plugins to the packages of this server", { linked });
    }
  }).pipe(logged("Could not link the plugins to the packages of this server"));
  yield* removeOldInstalls(plugins).pipe(
    logged("Could not remove the plugin installs that were replaced"),
  );
});
