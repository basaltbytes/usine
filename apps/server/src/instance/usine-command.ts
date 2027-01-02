import { Effect, Option } from "effect";
import { type InstanceManifest, type PackageManager, readManifest, serverPin } from "./manifest.ts";

/** Returns the command line that runs `usine` with `args` in the instance folder. */
export type UsineCommand = (args: string) => string;

/** Runs the script `usine` of the `package.json`, which passes its arguments on. */
const SCRIPT = {
  npm: "npm run usine --",
  pnpm: "pnpm usine",
  yarn: "yarn usine",
  bun: "bun run usine",
} satisfies Record<PackageManager, string>;

/** Runs the installed `usine`, also when the `package.json` has another script of that name. */
const BINARY = {
  npm: "npx usine",
  pnpm: "pnpm exec usine",
  yarn: "yarn exec usine",
  bun: "bunx usine",
} satisfies Record<PackageManager, string>;

const prefixOf = (manifest: InstanceManifest): string => {
  const { packageManager, linkedServer, usineScript } = manifest;
  // Without the server in its `package.json`, the folder uses a global install.
  if (Option.isNone(serverPin(manifest)) && Option.isNone(linkedServer)) return "usine";
  return (usineScript ? SCRIPT : BINARY)[packageManager];
};

/**
 * Returns how to run `usine` in the instance folder `directory`: with the package manager of its
 * `package.json` when that installs the server, and as the global `usine` otherwise, also when the
 * `package.json` can't be read.
 */
export const usineCommand = Effect.fn("Instance.usineCommand")(function* (directory: string) {
  yield* Effect.annotateCurrentSpan({ directory });
  const manifest = yield* readManifest(directory).pipe(
    Effect.catchTag("InstanceManifestError", ({ path, reason }) =>
      Effect.logWarning("package.json can't be read; the printed commands use the global usine", {
        path,
        reason,
      }).pipe(Effect.as(Option.none<InstanceManifest>())),
    ),
  );
  const prefix = Option.match(manifest, { onNone: () => "usine", onSome: prefixOf });
  const command: UsineCommand = (args) => `${prefix} ${args}`;
  return command;
});
