// @effect-diagnostics-next-line nodeBuiltinImport:off -- the fakes compute a path synchronously, and Digest is an effect
import { createHash } from "node:crypto";
import type { ContainerScope } from "../../src/remote/temporary-directory.ts";

/** Returns the machine directory of the `/tmp` of the Attempt `id`, whose container is in `scope`. */
export const temporaryDirectoryOf = (workerDirectory: string, scope: ContainerScope, id: string) =>
  `${workerDirectory}/container-tmp/${scope.instanceId}/${scope.runtime}-${scope.instance}-${createHash("sha256").update(id).digest("hex")}`;

/** A container on the fake machine. */
export interface FakeContainer {
  /** The ID that its `docker run` printed. */
  readonly id: string;
  /** The arguments of its `docker run`. */
  readonly args: ReadonlyArray<string>;
  readonly labels: ReadonlyMap<string, string>;
  /** The `--env-file` content read from standard input. */
  readonly environment: string;
  /** Whether its init runs. */
  running: boolean;
  /** Whether the kernel killed its init for memory, if it stopped. */
  initKilledForMemory: boolean;
  /** The processes that the kernel killed for memory since it started, which `memory.events` counts. */
  oomKills: number;
}

/** Answers `<runtime> ps --all --filter label=<label> --filter label=<label> --format <format>`. */
export const listContainers = (
  containers: ReadonlyMap<string, FakeContainer>,
  words: ReadonlyArray<string>,
): string => {
  const filters = words.flatMap((word, index) =>
    words[index - 1] === "--filter" ? [word.replace("label=", "")] : [],
  );
  const format = words[words.indexOf("--format") + 1] ?? "";
  return [...containers]
    .filter(([, { labels }]) =>
      filters.every((filter) => {
        const [key = "", ...value] = filter.split("=");
        return labels.get(key) === value.join("=");
      }),
    )
    .map(
      ([name, { labels }]) =>
        `${format
          .replaceAll("{{.Names}}", name)
          .replaceAll(/\{\{\.Label "([^"]+)"\}\}/gu, (_, key: string) => labels.get(key) ?? "")}\n`,
    )
    .join("");
};

/**
 * Answers the commands that manage the directories mounted at `/tmp` in containers and check
 * their storage, or returns `undefined` for others.
 */
export const respondToTemporaryDirectories = (
  machine: {
    readonly temporaryDirectories: Set<string>;
    readonly temporaryRemovalFails: boolean;
    readonly temporaryStorage: { readonly stdout: string; readonly exitCode: number };
  },
  line: string,
  words: ReadonlyArray<string>,
): { readonly stdout: string; readonly exitCode: number; readonly stderr?: string } | undefined => {
  const directories = machine.temporaryDirectories;
  // sh -c <script> sh <directories...>
  const paths = words.slice(4);
  if (line.includes("/.probe-")) return machine.temporaryStorage;
  if (line.includes("remove_tree() {")) {
    if (line.includes('chmod 1777 "$1/files"')) directories.add(paths[0] ?? "");
    else if (machine.temporaryRemovalFails)
      return { stdout: "", exitCode: 1, stderr: "rm: cannot remove: Input/output error" };
    else for (const path of paths) directories.delete(path);
    return { stdout: "", exitCode: 0 };
  }
  if (line.includes('exec find "$1"'))
    return {
      stdout: [...directories]
        .filter((path) => path.startsWith(`${paths[0] ?? ""}/`))
        .map((path) => `${path}\0`)
        .join(""),
      exitCode: 0,
    };
  return undefined;
};
