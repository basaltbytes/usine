import type { LoadedInstance } from "@usine/config/instance";
import { type AccessDenied, requirePermission } from "@usine/core/access";
import type { ItemNumber } from "@usine/core/item";
import { mergeRefusalMessage } from "@usine/core/merge";
import { localActor, requestActor } from "@usine/core/operator";
import {
  canonicalRepositoryName,
  type CommitSha,
  type RepositoryName,
} from "@usine/core/repository";
import { PullRequestMergeRecord, PullRequestMerges } from "@usine/engine/pull-request-merges";
import type { GitHubAppError } from "@usine/github/github-app";
import { type GitHubMergeRefusedError, GitHubMerges } from "@usine/github/merge";
import { ChangedPullRequest } from "@usine/github/polling";
import { Context, DateTime, Effect, Layer, Option, Result } from "effect";
import { PollingTriggers } from "../../polling-triggers.ts";
import { BoardItemNotFoundError } from "../board.ts";
import { TaskReader } from "../task/task.ts";
import type { TaskReadError } from "../task/view.ts";
import { repositoryScope } from "../access.ts";
import {
  mergeDecision,
  mergeMethod,
  MergeRefusedError,
  type PullRequestMerge,
  PullRequestMergeCheckView,
  PullRequestMergedView,
} from "./merge.ts";

/** A failure to read a pull request's merge state on GitHub or its Task. */
export type MergeCheckError = AccessDenied | TaskReadError | GitHubAppError;
/** A refused or failed merge. */
export type MergeError = MergeCheckError | MergeRefusedError | GitHubMergeRefusedError;

const makeMerger = Effect.gen(function* () {
  const tasks = yield* TaskReader;
  const github = yield* GitHubMerges;
  const records = yield* PullRequestMerges;
  const polling = yield* PollingTriggers;

  /**
   * Reads the pull request `number` on GitHub with its Task, and returns what usine would do: the
   * method, or the first refusal for a caller who read `expected`.
   */
  const inspect = Effect.fn("PullRequestMerger.inspect")(function* (
    instance: LoadedInstance,
    repository: RepositoryName,
    number: ItemNumber,
    expected: Option.Option<CommitSha>,
  ) {
    yield* Effect.annotateCurrentSpan({ repository, pullRequest: number });
    yield* requirePermission("read", repositoryScope(instance, repository));
    const task = yield* tasks.read(instance, repository, number, "summary");
    const item = task.items.find((item) => item.kind === "pr" && item.number === number);
    if (item === undefined) {
      yield* Effect.logInfo("Merge refused; the item is not a pull request of a task", {
        repository,
        item: number,
      });
      return yield* BoardItemNotFoundError.make({ repository, item: number });
    }
    const candidate = yield* github.candidate(repository, number);
    const canonical = canonicalRepositoryName(repository);
    const configured = Option.flatMap(
      Option.fromUndefinedOr(
        instance.config.repos.find(({ name }) => canonicalRepositoryName(name) === canonical),
      ),
      ({ mergeMethod }) => mergeMethod,
    );
    const decision = mergeDecision(candidate, {
      expected,
      releaseBranches:
        instance.config.projects.find((project) => project.includes(repository))?.releaseBranches ??
        [],
      running: task.runs.filter(({ state }) => state === "Running").map(({ id }) => id),
      configured,
    });
    return { item, candidate, method: mergeMethod(candidate, configured), decision } as const;
  });

  const check = Effect.fn("PullRequestMerger.check")(function* (
    instance: LoadedInstance,
    repository: RepositoryName,
    number: ItemNumber,
    expected: Option.Option<CommitSha>,
  ) {
    const { candidate, method, decision } = yield* inspect(instance, repository, number, expected);
    const refusal = Result.getFailure(decision);
    yield* Effect.logDebug("Checked a pull request merge", {
      repository,
      pullRequest: number,
      head: candidate.head,
      refusal: Option.match(refusal, { onNone: () => "none", onSome: ({ _tag }) => _tag }),
    });
    return PullRequestMergeCheckView.make({
      pullRequest: number,
      head: candidate.head,
      method: Option.getOrNull(method),
      refusal: Option.getOrNull(refusal),
      reason: Option.getOrNull(Option.map(refusal, mergeRefusalMessage)),
    });
  });

  const merge = Effect.fn("PullRequestMerger.merge")(function* (
    instance: LoadedInstance,
    request: PullRequestMerge,
  ) {
    const { repository, pullRequest, head } = request;
    yield* Effect.annotateCurrentSpan({ repository, pullRequest, head });
    const { item, candidate, decision } = yield* inspect(
      instance,
      repository,
      pullRequest,
      Option.some(head),
    );
    if (Result.isFailure(decision)) {
      const refusal = decision.failure;
      yield* Effect.logInfo("Merge refused", { repository, pullRequest, refusal: refusal._tag });
      return yield* MergeRefusedError.make({ repository, pullRequest, refusal });
    }
    const method = decision.success;
    const actor = yield* requestActor(instance.config.operator);
    const mergedBy = Option.getOrElse(actor, () => localActor);
    const commit = yield* github.merge(repository, pullRequest, head, method);
    const mergedAt = yield* DateTime.now;
    yield* records
      .record(
        PullRequestMergeRecord.make({
          repository,
          itemKey: item.itemKey,
          pullRequest,
          head,
          commit,
          method,
          mergedBy,
          mergedAt,
        }),
      )
      .pipe(
        Effect.catch((error) =>
          Effect.logError("Could not record the merge; the task history leaves it out", {
            repository,
            pullRequest,
            commit,
            errorTag: error._tag,
          }),
        ),
      );
    // GitHub deletes the branch itself when the repository sets it, and a fork's branch isn't the
    // repository's to delete. A branch that moved past the merged head keeps its new commits.
    const branchDeleted =
      candidate.deleteBranchOnMerge ||
      (!candidate.crossRepository &&
        (yield* github.deleteBranch(repository, candidate.headBranch, head).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not delete the merged branch; it stays on GitHub", {
              repository,
              pullRequest,
              branch: candidate.headBranch,
              errorTag: error._tag,
            }).pipe(Effect.as(false)),
          ),
        )));
    yield* polling.hint(
      repository,
      ChangedPullRequest.make({ number: pullRequest, updatedAt: mergedAt }),
      Option.none(),
    );
    yield* Effect.logInfo("Member merged a pull request", {
      repository,
      pullRequest,
      head,
      commit,
      method,
      mergedBy,
      branchDeleted,
    });
    return PullRequestMergedView.make({ pullRequest, method, head, commit, branchDeleted });
  });

  return { check, merge } as const;
});

/**
 * Merges pull requests with the checks that a member makes by hand: the head that they read, a
 * mergeable pull request with passed checks, no running Attempt on its Task, and no release
 * branch. The caller checks the member's access to merge.
 */
export class PullRequestMerger extends Context.Service<
  PullRequestMerger,
  {
    /**
     * Reads the pull request on GitHub with its Task and returns whether usine would merge it now,
     * with the method, or why it refuses. With `head`, a head that moved is a refusal too.
     */
    readonly check: (
      instance: LoadedInstance,
      repository: RepositoryName,
      pullRequest: ItemNumber,
      head: Option.Option<CommitSha>,
    ) => Effect.Effect<PullRequestMergeCheckView, MergeCheckError>;
    /**
     * Merges the pull request at the head that the member read, records the merge for its Task,
     * deletes the head branch when it belongs to the repository, and hints a refresh of the pull
     * request. Fails with `MergeRefusedError` for any refusal of `check`, and with
     * `GitHubMergeRefusedError` when GitHub refuses the merge.
     */
    readonly merge: (
      instance: LoadedInstance,
      merge: PullRequestMerge,
    ) => Effect.Effect<PullRequestMergedView, MergeError>;
  }
>()("@usine/orchestrator/operator/merge/merger/PullRequestMerger") {
  static readonly layer = Layer.effect(PullRequestMerger, makeMerger);
}
