// isUnder is a synchronous check for pure helpers, so it reads the separator directly.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { sep } from "node:path";

/** Returns whether `directory` is `root` or inside it, comparing whole path segments. */
export const isUnder = (directory: string, root: string): boolean =>
  directory === root || directory.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
