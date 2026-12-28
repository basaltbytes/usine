import { claudeVersionOutput } from "../claude-code.ts";
import { oneShotHandle } from "../handles.ts";

/** The attempt images on the fake machine, and those in its registry. */
export interface FakeImageState {
  /** What `podman info` reports, or `undefined` for a machine without Podman. */
  podmanInfo: string | undefined;
  /** Whether the attempt image is on the machine, even after a failed pull. */
  imageOnMachine: boolean;
  /** The stderr of a failed image pull. */
  pullError: string | undefined;
  /** The exit code of a failed image pull; the SSH client exits with 255 if it loses the machine. */
  pullExitCode: number;
  imageInspectFailure: { readonly exitCode: number; readonly stderr: string } | undefined;
  /** The ID of the image that each reference in `imageReferences` names. */
  imageId: string;
  pulledImageId: string;
  /** The references that the executor found or pulled. The machine has no image by another name. */
  readonly imageReferences: Set<string>;
  /** The image IDs that were on the machine, which stay when a pull moves the references. */
  readonly imageIds: Set<string>;
  /** Each `repository@digest` of an image, by image ID. */
  readonly repoDigests: Map<string, ReadonlyArray<string>>;
  /** The digest that the registry serves for the pulled reference, which a pull reports. */
  pulledDigest: string | undefined;
  /** The user ID inside an image other than `imageUserId`, by image ID. */
  readonly imageUserIds: Map<string, string>;
  /** What `claude --version` prints on the machine and in its images; `undefined` if it's missing. */
  claudeVersion: string | undefined;
  /** The ID of the image that each Attempt or preflight container started from, in order. */
  readonly startedImages: Array<string>;
}

/** Returns an image ID, or a digest, that starts with the hexadecimal digits `prefix`. */
export const fakeImageId = (prefix: string): string => `sha256:${prefix.padEnd(64, "0")}`;

export const fakeImageState = (): FakeImageState => ({
  podmanInfo: undefined,
  imageOnMachine: true,
  pullError: undefined,
  pullExitCode: 1,
  imageInspectFailure: undefined,
  imageId: fakeImageId("0123"),
  pulledImageId: fakeImageId("0123"),
  imageReferences: new Set(),
  imageIds: new Set(),
  repoDigests: new Map(),
  pulledDigest: undefined,
  imageUserIds: new Map(),
  claudeVersion: claudeVersionOutput,
  startedImages: [],
});

/** Returns the ID of the image on the machine that `reference`, a name or an ID, resolves to. */
export const resolveImage = (state: FakeImageState, reference: string): string | undefined => {
  if (!state.imageOnMachine) return undefined;
  if (state.imageReferences.has(reference)) return state.imageId;
  return [state.imageId, ...state.imageIds].find(
    (id) => id.replace(/^sha256:/u, "") === reference.replace(/^sha256:/u, ""),
  );
};

/** Prints the image `id` in the Go template `format`, as `docker image inspect` does. */
const formatImage = (state: FakeImageState, id: string, format: string) => {
  const podman = state.podmanInfo !== undefined;
  if (!podman && format.includes(".Digest}}"))
    return oneShotHandle("", 1, "template parsing error: can't evaluate field Digest");
  const digests = state.repoDigests.get(id) ?? [];
  const printed = format
    .replace("{{range .RepoDigests}} {{.}}{{end}}", digests.map((name) => ` ${name}`).join(""))
    .replace("{{.Id}}", podman ? id.replace(/^sha256:/u, "") : id)
    .replace("{{.Digest}}", state.pulledDigest ?? digests[0]?.split("@")[1] ?? id);
  if (printed.includes("{{")) throw new Error(`The fake runtime can't format ${format}`);
  return oneShotHandle(`${printed}\n`, 0);
};

/** Answers `<runtime> pull <image>`: the reference then names the image in the registry. */
export const pullImage = (state: FakeImageState, words: ReadonlyArray<string>) => {
  if (state.pullError !== undefined) return oneShotHandle("", state.pullExitCode, state.pullError);
  const reference = words.at(-1) ?? "";
  if (state.imageOnMachine) state.imageIds.add(state.imageId);
  state.imageOnMachine = true;
  state.imageId = state.pulledImageId;
  state.imageReferences.add(reference);
  // Docker's `--quiet` and Podman print no digest.
  const quiet = words.includes("--quiet") || state.podmanInfo !== undefined;
  return oneShotHandle(
    quiet || state.pulledDigest === undefined
      ? `${reference}\n`
      : `Pulling from worker\nDigest: ${state.pulledDigest}\nStatus: Downloaded\n${reference}\n`,
    0,
  );
};

/** Answers `<runtime> image inspect --format <format> <image>`. */
export const inspectImage = (state: FakeImageState, words: ReadonlyArray<string>) => {
  const failure = state.imageInspectFailure;
  if (failure !== undefined) return oneShotHandle("", failure.exitCode, failure.stderr);
  if (!state.imageOnMachine)
    return state.podmanInfo === undefined
      ? oneShotHandle("", 1)
      : oneShotHandle("", 125, "Error: image not known\n");
  state.imageReferences.add(words.at(-1) ?? "");
  return formatImage(state, state.imageId, words[words.indexOf("--format") + 1] ?? "");
};
