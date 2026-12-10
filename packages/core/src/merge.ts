import { type Brand, Schema } from "effect";
import { Message, MessageCode } from "./message.ts";
import { RunId } from "./run/id.ts";
import { CommitSha } from "./repository.ts";

/** How GitHub merges a pull request: a merge commit, one squashed commit, or rebased commits. */
export const MergeMethod = Schema.Literals(["merge", "squash", "rebase"]);
export type MergeMethod = typeof MergeMethod.Type;

/**
 * A pattern of branch names, such as `changeset-release/*`: `*` matches any characters except
 * `/`, and `**` matches any characters.
 */
export const BranchPattern = Schema.String.check(
  Schema.isPattern(/^\S+$/u, { message: "Expected a branch name pattern without spaces" }),
).pipe(Schema.brand("BranchPattern"));
export type BranchPattern = typeof BranchPattern.Type;

const escaped = (text: string) => text.replaceAll(/[.+?^${}()|[\]\\]/gu, "\\$&");

/** Returns whether the branch name `branch` matches `pattern`. */
export const matchesBranchPattern = (pattern: BranchPattern, branch: string): boolean =>
  new RegExp(
    `^${pattern
      .split("**")
      .map((part) => part.split("*").map(escaped).join("[^/]*"))
      .join(".*")}$`,
    "u",
  ).test(branch);

/** The pull request's head is no longer the commit that the caller read. */
export class HeadMoved extends Schema.TaggedClass<
  HeadMoved,
  Brand.Brand<"@usine/core/merge/HeadMoved">
>("MergeRefusal/HeadMoved")("HeadMoved", {
  /** The head that the caller read. */
  expected: CommitSha,
  /** The head on GitHub. */
  actual: CommitSha,
}) {}

/** The pull request is closed or already merged. */
export class PullRequestNotOpen extends Schema.TaggedClass<
  PullRequestNotOpen,
  Brand.Brand<"@usine/core/merge/PullRequestNotOpen">
>("MergeRefusal/PullRequestNotOpen")("PullRequestNotOpen", {
  state: Schema.Literals(["closed", "merged"]),
}) {}

/** The pull request is a draft. */
export class DraftPullRequest extends Schema.TaggedClass<
  DraftPullRequest,
  Brand.Brand<"@usine/core/merge/DraftPullRequest">
>("MergeRefusal/DraftPullRequest")("DraftPullRequest", {}) {}

/** The head branch matches a release branch pattern of the project, which usine never merges. */
export class ReleasePullRequest extends Schema.TaggedClass<
  ReleasePullRequest,
  Brand.Brand<"@usine/core/merge/ReleasePullRequest">
>("MergeRefusal/ReleasePullRequest")("ReleasePullRequest", {
  branch: Schema.String,
  pattern: BranchPattern,
}) {}

/** GitHub reports that the pull request conflicts with its base. */
export class MergeConflict extends Schema.TaggedClass<
  MergeConflict,
  Brand.Brand<"@usine/core/merge/MergeConflict">
>("MergeRefusal/MergeConflict")("MergeConflict", {}) {}

/** GitHub hasn't computed yet whether the pull request can merge. */
export class MergeabilityUnknown extends Schema.TaggedClass<
  MergeabilityUnknown,
  Brand.Brand<"@usine/core/merge/MergeabilityUnknown">
>("MergeRefusal/MergeabilityUnknown")("MergeabilityUnknown", {}) {}

/** No check or commit status has reported on the head yet. */
export class ChecksMissing extends Schema.TaggedClass<
  ChecksMissing,
  Brand.Brand<"@usine/core/merge/ChecksMissing">
>("MergeRefusal/ChecksMissing")("ChecksMissing", {}) {}

/** A check or commit status on the head hasn't finished. */
export class ChecksPending extends Schema.TaggedClass<
  ChecksPending,
  Brand.Brand<"@usine/core/merge/ChecksPending">
>("MergeRefusal/ChecksPending")("ChecksPending", {}) {}

/** A check or commit status on the head failed. */
export class ChecksFailed extends Schema.TaggedClass<
  ChecksFailed,
  Brand.Brand<"@usine/core/merge/ChecksFailed">
>("MergeRefusal/ChecksFailed")("ChecksFailed", {}) {}

/** An attempt runs, or is about to start, on the pull request's task. */
export class AttemptRunning extends Schema.TaggedClass<
  AttemptRunning,
  Brand.Brand<"@usine/core/merge/AttemptRunning">
>("MergeRefusal/AttemptRunning")("AttemptRunning", {
  runId: RunId,
  /** `Queued` while the run waits for an attempt to start, else `Running`. */
  state: Schema.Literals(["Queued", "Running"]),
}) {}

/** The repository setting names a merge method that the repository doesn't allow. */
export class MergeMethodNotAllowed extends Schema.TaggedClass<
  MergeMethodNotAllowed,
  Brand.Brand<"@usine/core/merge/MergeMethodNotAllowed">
>("MergeRefusal/MergeMethodNotAllowed")("MergeMethodNotAllowed", {
  method: MergeMethod,
}) {}

/** The repository setting names no merge method, and the repository allows none that usine uses. */
export class NoMethod extends Schema.TaggedClass<
  NoMethod,
  Brand.Brand<"@usine/core/merge/NoMethod">
>("MergeRefusal/NoMethod")("NoMethod", {}) {}

/** Why usine refuses to merge a pull request. */
export const MergeRefusal = Schema.Union([
  HeadMoved,
  PullRequestNotOpen,
  DraftPullRequest,
  ReleasePullRequest,
  MergeConflict,
  MergeabilityUnknown,
  ChecksMissing,
  ChecksPending,
  ChecksFailed,
  AttemptRunning,
  MergeMethodNotAllowed,
  NoMethod,
]);
export type MergeRefusal = typeof MergeRefusal.Type;

const short = (sha: CommitSha) => sha.slice(0, 7);

/** Returns why usine refuses the merge, as one sentence. */
export const mergeRefusalMessage = (refusal: MergeRefusal): string => {
  switch (refusal._tag) {
    case "HeadMoved":
      return `The head moved from ${short(refusal.expected)} to ${short(refusal.actual)}. Read the new commits before you merge.`;
    case "PullRequestNotOpen":
      return `The pull request is ${refusal.state}.`;
    case "DraftPullRequest":
      return "The pull request is a draft.";
    case "ReleasePullRequest":
      return `The branch ${refusal.branch} matches the release branch pattern ${refusal.pattern}, which usine never merges.`;
    case "MergeConflict":
      return "The pull request conflicts with its base.";
    case "MergeabilityUnknown":
      return "GitHub is still checking whether the pull request can merge. Try again in a moment.";
    case "ChecksMissing":
      return "No check has reported on the head yet.";
    case "ChecksPending":
      return "Checks on the head are still running.";
    case "ChecksFailed":
      return "A check on the head failed.";
    case "AttemptRunning":
      return refusal.state === "Queued"
        ? `An attempt is about to start on the task, in run ${refusal.runId}.`
        : `An attempt is running on the task, in run ${refusal.runId}.`;
    case "MergeMethodNotAllowed":
      return `The repository setting names the ${refusal.method} method, which the repository doesn't allow.`;
    case "NoMethod":
      return "The repository allows no merge method that usine can use.";
  }
};

const snakeCase = (tag: string) => tag.replaceAll(/(?<=[a-z])(?=[A-Z])/gu, "_").toLowerCase();

/**
 * Returns why usine refuses the merge as a message: the code `merge.` followed by the refusal's
 * name in snake case, such as `merge.head_moved`, the refusal's fields as data, and its sentence.
 */
export const mergeRefusalReason = (refusal: MergeRefusal): Message => {
  const { _tag, ...data } = refusal;
  return Message.make({
    code: MessageCode.make(`merge.${snakeCase(_tag)}`),
    data,
    message: mergeRefusalMessage(refusal),
  });
};
