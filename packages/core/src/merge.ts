import { type Brand, Schema } from "effect";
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

/** usine would merge with another method than the one that the caller confirmed. */
export class MethodChanged extends Schema.TaggedClass<
  MethodChanged,
  Brand.Brand<"@usine/core/merge/MethodChanged">
>(
  // Stryker disable next-line StringLiteral: The identifier names the class in schema documents, not in its values.
  "MergeRefusal/MethodChanged",
)("MethodChanged", {
  /** The method that the caller confirmed. */
  expected: MergeMethod,
  /** The method that usine would merge with now. */
  actual: MergeMethod,
}) {}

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
  MethodChanged,
]);
export type MergeRefusal = typeof MergeRefusal.Type;
