import { tmpdir } from "node:os";
// These are synchronous checks for pure helpers, so they read and join paths directly.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { resolve, sep } from "node:path";
import { Option } from "effect";

/** Returns whether `directory` is `root` or inside it, comparing whole path segments. */
export const isUnder = (directory: string, root: string): boolean =>
  directory === root || directory.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);

/**
 * Returns the directories the OS may clear: `os.tmpdir()`, `$TMPDIR`, and common temp locations.
 */
export const volatileRoots = (environmentTmpdir: Option.Option<string>): ReadonlyArray<string> =>
  [
    ...new Set([
      tmpdir(),
      ...Option.toArray(environmentTmpdir),
      "/tmp",
      "/private/tmp",
      "/var/folders",
      "/private/var/folders",
    ]),
  ]
    .filter((root) => root.length > 0)
    .map((root) => resolve(root));

/** Returns the volatile root that contains `directory`, if any, without resolving symlinks. */
export const volatileRoot = (
  directory: string,
  roots: ReadonlyArray<string>,
): Option.Option<string> => {
  const resolved = resolve(directory);
  return Option.fromNullishOr(roots.find((root) => isUnder(resolved, root)));
};
