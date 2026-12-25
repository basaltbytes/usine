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

/**
 * Answers the script that lists containers, `sh -c <script> sh <runtime> <label> <label> <format>`.
 * Applies only the filters that the script passes to the runtime, as a runtime does.
 */
export const listContainers = (
  containers: ReadonlyMap<string, FakeContainer>,
  words: ReadonlyArray<string>,
): string => {
  const [, , script = "", ...parameters] = words;
  const filters = Array.from(
    script.matchAll(/--filter "label=\$(\d)"/gu),
    ([, index]) => parameters[Number(index)] ?? "",
  );
  const format = parameters.at(-1) ?? "";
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
    readonly temporaryStorage: { readonly runsPrograms: boolean; readonly options: string };
  },
  line: string,
  words: ReadonlyArray<string>,
): { readonly stdout: string; readonly exitCode: number; readonly stderr?: string } | undefined => {
  const directories = machine.temporaryDirectories;
  // sh -c <script> sh <directories...>
  const paths = words.slice(4);
  if (line.includes("findmnt")) {
    const { runsPrograms, options } = machine.temporaryStorage;
    return { stdout: `${runsPrograms ? "exec" : "noexec"}\n${options}\n`, exitCode: 0 };
  }
  if (line.includes("remove_tree() {")) {
    if (line.includes('chmod 1777 "$1"')) directories.add(paths[0] ?? "");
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
