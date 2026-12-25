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
 * Answers the commands that manage the directories mounted at `/tmp` in containers, or returns
 * `undefined` for others.
 */
export const respondToTemporaryDirectories = (
  directories: Set<string>,
  line: string,
  words: ReadonlyArray<string>,
): string | undefined => {
  // sh -c <script> sh <directories...>
  const paths = words.slice(4);
  if (line.includes("remove_tree() {")) {
    if (line.includes('chmod 1777 "$1"')) directories.add(paths[0] ?? "");
    else for (const path of paths) directories.delete(path);
    return "";
  }
  if (line.includes('exec find "$1"'))
    return [...directories]
      .filter((path) => path.startsWith(`${paths[0] ?? ""}/`))
      .map((path) => `${path}\0`)
      .join("");
  return undefined;
};
