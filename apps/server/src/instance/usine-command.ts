import { Effect, Option } from "effect";
import { type InstanceManifest, readManifest, serverPin } from "./manifest.ts";

/** Returns the command line that runs `usine` with `args` in the instance folder. */
export type UsineCommand = (args: string) => string;

const prefixOf = (manifest: InstanceManifest): string => {
  const { packageManager, linkedServer, usineScript } = manifest;
  // Without the server in its `package.json`, the folder uses a global install.
  if (!usineScript && Option.isNone(serverPin(manifest)) && Option.isNone(linkedServer)) {
    return "usine";
  }
  switch (packageManager) {
    case "npm":
      return usineScript ? "npm run usine --" : "npx usine";
    case "bun":
      return "bun run usine";
    case "pnpm":
    case "yarn":
      return `${packageManager} usine`;
  }
};

/**
 * Returns how to run `usine` in the instance folder `directory`: with the package manager of its
 * `package.json` when that installs the server, and as the global `usine` otherwise, also when the
 * `package.json` can't be read.
 */
export const usineCommand = Effect.fn("Instance.usineCommand")(function* (directory: string) {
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
