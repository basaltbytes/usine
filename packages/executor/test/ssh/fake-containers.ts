// @effect-diagnostics-next-line nodeBuiltinImport:off -- the fakes compute a path synchronously, and Digest is an effect
import { createHash } from "node:crypto";
import { ContainerStore } from "../../src/remote/store.ts";
import type { ContainerScope } from "../../src/remote/temporary-directory.ts";

const digestOf = (text: string) => createHash("sha256").update(text).digest("hex");

/** Returns the machine directory of the `/tmp` of the Attempt `id`, whose container is in `scope`. */
export const temporaryDirectoryOf = (workerDirectory: string, scope: ContainerScope, id: string) =>
  `${workerDirectory}/container-tmp/${scope.instanceId}/${scope.runtime}-${scope.instance}-${digestOf(scope.store).slice(0, 16)}-${digestOf(id)}`;

/** The container store that the fake machine's runtime reaches until a test changes it. */
export const CONTAINER_STORE = ContainerStore.make("daemon-1 /var/lib/docker overlay2");

/** The fake machine's directories for the `/tmp` of containers, and what decides on them. */
export interface TemporaryDirectoryState {
  /** The identity of the store that the runtime's CLI reaches. */
  containerStore: string;
  /** The directories on the machine that containers mount at `/tmp`. */
  readonly temporaryDirectories: Set<string>;
  /** Whether each removal of temporary directories fails and leaves them. */
  temporaryRemovalFails: boolean;
  /** The answer of the check that programs run from the storage of the temporary directories. */
  temporaryStorage: { readonly stdout: string; readonly exitCode: number };
}

export const temporaryDirectoryState = (): TemporaryDirectoryState => ({
  containerStore: CONTAINER_STORE,
  temporaryDirectories: new Set(),
  temporaryRemovalFails: false,
  temporaryStorage: { stdout: "exec\n", exitCode: 0 },
});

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
 * Answers the commands that manage the directories mounted at `/tmp` in containers, check their
 * storage, and identify the container store, or returns `undefined` for others.
 */
export const respondToTemporaryDirectories = (
  machine: TemporaryDirectoryState,
  line: string,
  words: ReadonlyArray<string>,
): { readonly stdout: string; readonly exitCode: number; readonly stderr?: string } | undefined => {
  const directories = machine.temporaryDirectories;
  // sh -c <script> sh <directories...>
  const paths = words.slice(4);
  if (line.includes("{{.DockerRootDir}} {{.Driver}}"))
    return { stdout: `${machine.containerStore}\n`, exitCode: 0 };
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

/** What `podman info` reports on a supported machine. */
export const podmanInfo = () => ({
  version: { Version: "5.4.2" },
  host: {
    security: { rootless: true },
    serviceIsRemote: false,
    cgroupVersion: "v2",
    cgroupManager: "systemd",
    cgroupControllers: ["cpu", "memory", "pids"],
    kernel: "6.12.43+deb13-amd64",
    ociRuntime: { name: "crun", version: "crun version 1.21" },
  },
});
