import { InstanceDirectory } from "@usine/core/instance";
import { MINIMUM_NODE_VERSION } from "@usine/core/node-version";
import { ReleaseVersion } from "@usine/core/upgrade";
import { type Brand, Config, Effect, FileSystem, Match, Path, Schema } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { environmentTemplate } from "./environment.ts";

const Installer = Schema.Literals(["npm", "pnpm"]);
type Installer = typeof Installer.Type;

export const Template = Schema.Literals(["empty", "essential"]);
export type Template = typeof Template.Type;

const PackageManifest = Schema.Struct({
  private: Schema.Boolean,
  scripts: Schema.Struct({ usine: Schema.String }),
  dependencies: Schema.Struct({ "@usine/server": ReleaseVersion }),
  engines: Schema.Struct({ node: Schema.String }),
});

class ScaffoldError extends Schema.TaggedError<
  ScaffoldError,
  Brand.Brand<"@usine/create-usine/scaffold/ScaffoldError">
>("create-usine/ScaffoldError")("ScaffoldError", {
  directory: InstanceDirectory,
  message: Schema.String,
}) {}

export const detectInstaller = Effect.fn("Scaffold.detectInstaller")(function* (
  directory: InstanceDirectory,
) {
  yield* Effect.annotateCurrentSpan({ directory });
  const userAgent = yield* Config.String("npm_config_user_agent").pipe(Config.withDefault("npm"));
  return yield* Schema.decodeUnknownEffect(Installer)(userAgent.split("/")[0]).pipe(
    Effect.mapError(() =>
      ScaffoldError.make({
        directory,
        message: "Use npm create usine@latest <folder> or pnpm create usine <folder>.",
      }),
    ),
  );
});

// The postinstall script of `protobufjs` only prints a version warning. pnpm 11 and later fail an
// install that has no decision for a dependency's script. pnpm 10.4 and earlier need `packages`.
const pnpmWorkspace = `packages:
  - .
allowBuilds:
  protobufjs: false
`;

const copyEssentialTemplate = Effect.fn("Scaffold.copyEssentialTemplate")(function* (
  directory: InstanceDirectory,
) {
  yield* Effect.annotateCurrentSpan({ directory, template: "essential" });
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sourceRoot = yield* path.fromFileUrl(new URL("./templates/essential", import.meta.url));
  const entries = yield* fs.readDirectory(sourceRoot, { recursive: true });
  for (const relative of entries) {
    const source = path.join(sourceRoot, relative);
    const info = yield* fs.stat(source);
    if (info.type !== "File") continue;
    const target = path.join(directory, relative);
    yield* fs.makeDirectory(path.dirname(target), { recursive: true });
    const content = yield* fs.readFileString(source);
    yield* fs.writeFileString(target, content, { flag: "wx" });
  }
  yield* Effect.logInfo("Applied starter template", { directory, template: "essential" });
});

export const scaffold = Effect.fn("Scaffold.create")(function* (
  directory: InstanceDirectory,
  serverVersion: ReleaseVersion,
  installer: Installer,
  template: Template,
) {
  yield* Effect.annotateCurrentSpan({ directory, serverVersion, installer, template });
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (yield* fs.exists(directory)) {
    if ((yield* fs.readDirectory(directory)).length > 0) {
      yield* Effect.logWarning("Scaffold refused a nonempty folder", { directory });
      return yield* ScaffoldError.make({ directory, message: "Choose a new or empty folder." });
    }
  } else {
    yield* fs.makeDirectory(directory, { recursive: true });
  }
  const manifest = {
    private: true,
    scripts: { usine: "usine" },
    dependencies: { "@usine/server": serverVersion },
    engines: { node: `>=${MINIMUM_NODE_VERSION}` },
  };
  const serializedManifest = yield* Schema.encodeEffect(
    Schema.fromJsonString(PackageManifest, { space: 2 }),
  )(manifest).pipe(Effect.orDie);
  yield* fs.writeFileString(path.join(directory, "package.json"), `${serializedManifest}\n`, {
    flag: "wx",
  });
  yield* fs.writeFileString(path.join(directory, ".gitignore"), ".usine/\nnode_modules/\n.env\n", {
    flag: "wx",
  });
  yield* fs.writeFileString(path.join(directory, ".env"), environmentTemplate, {
    flag: "wx",
    mode: 0o600,
  });
  if (installer === "pnpm") {
    yield* fs.writeFileString(path.join(directory, "pnpm-workspace.yaml"), pnpmWorkspace, {
      flag: "wx",
    });
  }
  yield* Match.value(template).pipe(
    Match.when("empty", () => Effect.void),
    Match.when("essential", () => copyEssentialTemplate(directory)),
    Match.exhaustive,
  );
  yield* Effect.logInfo("Installing the pinned usine server", {
    directory,
    serverVersion,
    installer,
  });
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  // The folder's `pnpm-workspace.yaml` makes it its own workspace. `--ignore-workspace` would make
  // pnpm skip that file, and `allowBuilds` with it.
  const installArgs = installer === "pnpm" ? ["install"] : ["install", "--workspaces=false"];
  const installCommand = [installer, ...installArgs].join(" ");
  const exitCode = yield* spawner.exitCode(
    ChildProcess.make(installer, installArgs, {
      cwd: directory,
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    }),
  );
  if (exitCode !== 0) {
    yield* Effect.logError("Scaffold installation failed", { directory, installer, exitCode });
    return yield* ScaffoldError.make({
      directory,
      message: `Installation exited with status ${exitCode}. Run ${installCommand} in this folder to retry.`,
    });
  }
  const lockfile = installer === "npm" ? "package-lock.json" : "pnpm-lock.yaml";
  if (!(yield* fs.exists(path.join(directory, lockfile)))) {
    yield* Effect.logError("Scaffold installation produced no lockfile", {
      directory,
      installer,
      lockfile,
    });
    return yield* ScaffoldError.make({
      directory,
      message: `Installation did not write ${lockfile}. Enable lockfiles and run ${installCommand} in this folder.`,
    });
  }
  yield* Effect.logInfo("Runtime folder created", {
    directory,
    serverVersion,
    installer,
    template,
    lockfile,
  });
});
