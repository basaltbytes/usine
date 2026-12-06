import type { CommitSha } from "@usine/core/repository";
import type { RunId } from "@usine/core/run";
import type { TaskOutputView, TaskView } from "@usine/orchestrator/operator";
import { Option, Schema } from "effect";

/** The output type of a compiled balade walkthrough. */
const WALKTHROUGH_TYPE = "balade.walkthrough";

/** Returns the task's walkthroughs, newest first, as the task read orders its outputs. */
export const walkthroughsOf = (task: TaskView): ReadonlyArray<TaskOutputView> =>
  (task.outputs ?? []).filter(({ type }) => type === WALKTHROUGH_TYPE);

/** Returns the task's outputs that aren't walkthroughs, newest first. */
export const otherOutputsOf = (task: TaskView): ReadonlyArray<TaskOutputView> =>
  (task.outputs ?? []).filter(({ type }) => type !== WALKTHROUGH_TYPE);

/** Returns the loop of the task's run `runId`, or the run ID when the task doesn't list the run. */
export const runLoop = (task: TaskView, runId: RunId): string =>
  [...(task.commentRuns ?? []), ...task.runs].find(({ id }) => id === runId)?.loop ?? runId;

/** Returns the last polled head of the output's pull request, if the task knows it. */
export const pullRequestHead = (task: TaskView, output: TaskOutputView): CommitSha | undefined =>
  task.items.find(({ kind, number }) => kind === "pr" && number === output.pullRequest)?.pullRequest
    ?.head;

// The content of a walkthrough output: the compiled payload beside the Markdoc source it came from.
const WalkthroughContent = Schema.Struct({ payload: Schema.Json });
const decodeWalkthroughContent = Schema.decodeUnknownOption(WalkthroughContent);

/**
 * Returns the compiled payload of a walkthrough output's content, `{ payload, source }`. Content
 * of another shape is returned as it is, and the viewer reports that it can't read it.
 */
export const walkthroughPayload = (content: Schema.Json): Schema.Json =>
  Option.match(decodeWalkthroughContent(content), {
    onNone: () => content,
    onSome: ({ payload }) => payload,
  });

const decodeJsonObject = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Json));

/** Returns the pull request state that the viewer shows for the last polled state of `item`. */
export const pullRequestState = (
  task: TaskView,
  output: TaskOutputView,
): "open" | "closed" | "merged" | undefined => {
  const item = task.items.find(
    ({ kind, number }) => kind === "pr" && number === output.pullRequest,
  );
  switch (item?.state) {
    case "pr-open":
      return "open";
    case "pr-closed":
      return "closed";
    case "pr-merged":
      return "merged";
    default:
      return undefined;
  }
};

/**
 * Returns `payload` with its pull request state replaced by `state`. A walkthrough keeps the state
 * that its pull request had when it was built, so one built before the merge would say "Open".
 */
export const withPullRequestState = (
  payload: Schema.Json,
  state: "open" | "closed" | "merged" | undefined,
): Schema.Json => {
  if (state === undefined) return payload;
  return Option.match(
    Option.flatMap(decodeJsonObject(payload), (fields) =>
      Option.map(decodeJsonObject(fields["pr"]), (pr) => ({ ...fields, pr: { ...pr, state } })),
    ),
    { onNone: () => payload, onSome: (shown) => shown },
  );
};

// The fields of a compiled payload that tell how far its pin was from the head it compiled against.
const CompiledHead = Schema.Struct({
  commit: Schema.String,
  headDistance: Schema.Int,
  pr: Schema.Struct({ head: Schema.String }),
});
const decodeCompiledHead = Schema.decodeUnknownOption(CompiledHead);

/**
 * Returns the number of commits between the walkthrough's pin, the payload's `commit`, and the
 * pull request's `head`: 0 when the pin is that head, and the compiled distance when the payload
 * was compiled against it. Undefined when neither tells it, and then the viewer shows the compiled
 * distance.
 */
export const headDistance = (
  head: CommitSha | undefined,
  payload: Schema.Json,
): number | undefined =>
  head === undefined
    ? undefined
    : Option.match(decodeCompiledHead(payload), {
        onNone: () => undefined,
        onSome: (compiled) =>
          compiled.commit === head
            ? 0
            : compiled.pr.head === head
              ? compiled.headDistance
              : undefined,
      });

// The changed files of a compiled payload, with the line counts that the compiler read from git.
const CompiledFiles = Schema.Struct({
  files: Schema.Array(Schema.Struct({ additions: Schema.Int, deletions: Schema.Int })),
});
const decodeCompiledFiles = Schema.decodeUnknownOption(CompiledFiles);

/** The size of a walkthrough's diff: its changed files and their added and deleted lines. */
export type DiffSize = {
  readonly files: number;
  readonly additions: number;
  readonly deletions: number;
};

/** Returns the size of the diff that `payload` walks through, or `undefined` when it lists no files. */
export const diffSize = (payload: Schema.Json): DiffSize | undefined =>
  Option.match(decodeCompiledFiles(payload), {
    onNone: () => undefined,
    onSome: ({ files }) => ({
      files: files.length,
      additions: files.reduce((sum, file) => sum + file.additions, 0),
      deletions: files.reduce((sum, file) => sum + file.deletions, 0),
    }),
  });
