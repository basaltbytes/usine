import {
  AttemptRunning,
  type BranchPattern,
  ChecksFailed,
  ChecksMissing,
  ChecksPending,
  DraftPullRequest,
  HeadMoved,
  matchesBranchPattern,
  MergeabilityUnknown,
  MergeConflict,
  MergeMethod,
  MergeMethodNotAllowed,
  MergeRefusal,
  MethodChanged,
  NoMethod,
  PullRequestNotOpen,
  ReleasePullRequest,
} from "@usine/core/merge";
import { CommitSha } from "@usine/core/repository";
import type { RunId } from "@usine/core/run";
import type { MergeCandidate } from "@usine/github/merge";
import { Option, Result } from "effect";

/** What decides a merge besides the pull request on GitHub. */
export interface MergeContext {
  /** The head that the caller read, or `None` for a check that names no head. */
  readonly expected: Option.Option<CommitSha>;
  /** The method that the caller confirmed, or `None` for a caller that names none. */
  readonly confirmed: Option.Option<MergeMethod>;
  /** The release branch patterns of the repository's project. */
  readonly releaseBranches: ReadonlyArray<BranchPattern>;
  /** The Runs of the pull request's Task that an Attempt runs in or is about to start in. */
  readonly active: ReadonlyArray<{ readonly id: RunId; readonly state: "Queued" | "Running" }>;
  /** The merge method that the repository setting names. */
  readonly configured: Option.Option<MergeMethod>;
}

/**
 * Returns the method that usine merges `candidate` with: the configured one, else squash when the
 * repository allows it, else merge, else rebase. `None` when the repository doesn't allow the
 * configured method, or allows none.
 */
export const mergeMethod = (
  candidate: MergeCandidate,
  configured: Option.Option<MergeMethod>,
): Option.Option<MergeMethod> => {
  if (Option.isSome(configured))
    return candidate.methods.includes(configured.value) ? configured : Option.none();
  if (candidate.methods.includes("squash")) return Option.some("squash");
  return Option.fromUndefinedOr(candidate.methods[0]);
};

/**
 * Returns the method that usine merges `candidate` with in `context`, or the first reason that it
 * refuses, in the order that a member fixes them.
 */
export const mergeDecision = (
  candidate: MergeCandidate,
  context: MergeContext,
): Result.Result<MergeMethod, MergeRefusal> => {
  if (candidate.state !== "open")
    return Result.fail(PullRequestNotOpen.make({ state: candidate.state }));
  // GitHub merges at its pull request head, which lags a push to the branch.
  if (candidate.branchHead !== candidate.head)
    return Result.fail(HeadMoved.make({ expected: candidate.head, actual: candidate.branchHead }));
  if (Option.isSome(context.expected) && context.expected.value !== candidate.head)
    return Result.fail(
      HeadMoved.make({ expected: context.expected.value, actual: candidate.head }),
    );
  const release = context.releaseBranches.find((pattern) =>
    matchesBranchPattern(pattern, candidate.headBranch),
  );
  if (release !== undefined)
    return Result.fail(ReleasePullRequest.make({ branch: candidate.headBranch, pattern: release }));
  if (candidate.draft) return Result.fail(DraftPullRequest.make({}));
  if (candidate.mergeable === "conflicting") return Result.fail(MergeConflict.make({}));
  if (candidate.mergeable === "unknown") return Result.fail(MergeabilityUnknown.make({}));
  switch (candidate.checks) {
    case "none":
      return Result.fail(ChecksMissing.make({}));
    case "pending":
      return Result.fail(ChecksPending.make({}));
    case "failure":
      return Result.fail(ChecksFailed.make({}));
    case "success":
      break;
  }
  const [active] = context.active;
  if (active !== undefined)
    return Result.fail(AttemptRunning.make({ runId: active.id, state: active.state }));
  return Option.match(mergeMethod(candidate, context.configured), {
    onNone: () =>
      Result.fail(
        Option.match(context.configured, {
          onNone: (): MergeRefusal => NoMethod.make({}),
          onSome: (method) => MergeMethodNotAllowed.make({ method }),
        }),
      ),
    onSome: (method) =>
      Option.isSome(context.confirmed) && context.confirmed.value !== method
        ? Result.fail(MethodChanged.make({ expected: context.confirmed.value, actual: method }))
        : Result.succeed(method),
  });
};
