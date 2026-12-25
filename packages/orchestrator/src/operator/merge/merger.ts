import type { LoadedInstance } from "@usine/config/instance";
import {
  type AccessDenied,
  permits,
  RequestPermissions,
  requirePermission,
} from "@usine/core/access";
import { allowed, refused } from "@usine/core/can";
import { mergeRefusalReason } from "@usine/api/messages";
import type { MergeMethod } from "@usine/core/merge";
import { localActor, requestActor } from "@usine/core/operator";
import {
  canonicalRepositoryName,
  type CommitSha,
  type RepositoryName,
} from "@usine/core/repository";
import { PullRequestMergeRecord, PullRequestMerges } from "@usine/engine/pull-request-merges";
import type { GitHubError } from "@usine/github/identity";
import {
  type GitHubMergeRefusedError,
  GitHubMerges,
  type MergeCandidate,
} from "@usine/github/merge";
import { Context, DateTime, Effect, Layer, Option, Result } from "effect";
import { pullRequestStreamName } from "@usine/github/items";
import { type GitHubItemNumber, gitHubItemKey } from "@usine/github/item";
import { TriggerSources } from "../../plugins/supervisor.ts";
import { GitHubBackoff } from "../../github-client/backoff.ts";
import { RefreshHint } from "@usine/plugin/source";
import { BoardItemNotFoundError } from "../errors.ts";
import { TaskReader } from "../task/task.ts";
import type { TaskReadError } from "../errors.ts";
import { repositoryScope } from "../access.ts";
import { accessDenied } from "../can.ts";
import { writeDeclarations } from "../operations/declarations.ts";
import {
  type PullRequestMerge,
  PullRequestMergeCheckView,
  PullRequestMergedView,
} from "@usine/api/task";
import { mergeDecision, mergeMethod } from "./decision.ts";
import { MergeRefusedError } from "../errors.ts";

/** A failure to read a pull request's merge state on GitHub or its Task. */
export type MergeCheckError = AccessDenied | TaskReadError | GitHubError;
/** A refused or failed merge. */
export type MergeError = MergeCheckError | MergeRefusedError | GitHubMergeRefusedError;

const makeMerger = Effect.gen(function* () {
  const tasks = yield* TaskReader;
  const github = yield* GitHubMerges;
  const records = yield* PullRequestMerges;
  const sources = yield* TriggerSources;
  const backoff = yield* GitHubBackoff;

  /**
   * Reads the pull request `number` on GitHub with its Task, and returns what usine would do: the
   * method, or the first refusal for a caller who read `expected` and confirmed `confirmed`.
   */
  const inspect = Effect.fn("PullRequestMerger.inspect")(function* (
    instance: LoadedInstance,
    repository: RepositoryName,
    number: GitHubItemNumber,
    expected: Option.Option<CommitSha>,
    confirmed: Option.Option<MergeMethod>,
  ) {
    yield* Effect.annotateCurrentSpan({ repository, pullRequest: number });
    yield* requirePermission("read", repositoryScope(instance, repository));
    const task = yield* tasks.summary(instance, repository, number);
    const item = task.items.find((item) => item.kind === "pr" && item.number === number);
    if (item === undefined) {
      yield* Effect.logInfo("Merge refused; the item is not a pull request of a task", {
        repository,
        item: number,
      });
      return yield* BoardItemNotFoundError.make({ repository, item: number });
    }
    const candidate = yield* backoff.observe(github.candidate(repository, number));
    const canonical = canonicalRepositoryName(repository);
    const configured = Option.flatMap(
      Option.fromUndefinedOr(
        instance.config.repos.find(({ name }) => canonicalRepositoryName(name) === canonical),
      ),
      ({ mergeMethod }) => mergeMethod,
    );
    const decision = mergeDecision(candidate, {
      expected,
      confirmed,
      releaseBranches:
        instance.config.projects.find((project) => project.includes(repository))?.releaseBranches ??
        [],
      active: task.runs.flatMap(({ id, state: { _tag: state } }) =>
        state === "Queued" || state === "Running" ? [{ id, state }] : [],
      ),
      configured,
    });
    return { item, candidate, method: mergeMethod(candidate, configured), decision } as const;
  });

  /**
   * Deletes the merged head branch unless it is a fork's, which isn't the repository's to delete,
   * or GitHub deletes it after the merge itself. Returns whether the branch is deleted.
   */
  const deleteMergedBranch = Effect.fn("PullRequestMerger.deleteMergedBranch")(function* (
    repository: RepositoryName,
    pullRequest: GitHubItemNumber,
    candidate: MergeCandidate,
    head: CommitSha,
  ) {
    const branch = candidate.headBranch;
    if (candidate.crossRepository) {
      yield* Effect.logInfo("The merged branch is in another repository; it stays", {
        repository,
        pullRequest,
        branch,
      });
      return false;
    }
    if (candidate.deleteBranchOnMerge) {
      yield* Effect.logInfo("The repository deletes the merged branch itself", {
        repository,
        pullRequest,
        branch,
      });
      return true;
    }
    return yield* backoff.observe(github.deleteBranch(repository, branch, head)).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not delete the merged branch; it stays on GitHub", {
          repository,
          pullRequest,
          branch,
          errorTag: error._tag,
        }).pipe(Effect.as(false)),
      ),
    );
  });

  const check = Effect.fn("PullRequestMerger.check")(function* (
    instance: LoadedInstance,
    repository: RepositoryName,
    number: GitHubItemNumber,
    expected: Option.Option<CommitSha>,
  ) {
    const scope = repositoryScope(instance, repository);
    yield* requirePermission("read", scope);
    const grants = yield* RequestPermissions;
    const permission = writeDeclarations.mergePullRequest.permission;
    if (!permits(grants, permission, scope)) {
      yield* Effect.logInfo("Merge check refused; the member can't merge in this project", {
        repository,
        pullRequest: number,
        permission,
      });
      return PullRequestMergeCheckView.make({
        pullRequest: number,
        head: null,
        method: null,
        can: { merge: refused(accessDenied(permission, scope, "operator.mergePullRequest")) },
      });
    }
    const { candidate, method, decision } = yield* inspect(
      instance,
      repository,
      number,
      expected,
      Option.none(),
    );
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
      can: {
        merge: Option.match(refusal, {
          onSome: (refusal) => refused(mergeRefusalReason(refusal)),
          onNone: () => allowed,
        }),
      },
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
      Option.fromUndefinedOr(request.method),
    );
    if (Result.isFailure(decision)) {
      const refusal = decision.failure;
      yield* Effect.logInfo("Merge refused", { repository, pullRequest, refusal: refusal._tag });
      return yield* MergeRefusedError.make({ repository, pullRequest, refusal });
    }
    const method = decision.success;
    const actor = yield* requestActor(instance.config.operator);
    const mergedBy = Option.getOrElse(actor, () => localActor);
    yield* Effect.logInfo("Member is merging a pull request", {
      repository,
      pullRequest,
      head,
      method,
      mergedBy,
    });
    // Once GitHub merges, the record has to follow, even when the request is interrupted.
    const { commit } = yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const commit = yield* backoff.observe(github.merge(repository, pullRequest, head, method));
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
        return { commit, mergedAt } as const;
      }),
    );
    const branchDeleted = yield* deleteMergedBranch(repository, pullRequest, candidate, head);
    yield* sources
      .refreshStream(
        pullRequestStreamName,
        RefreshHint.Item({
          repository,
          stream: pullRequestStreamName,
          item: gitHubItemKey(repository, pullRequest),
        }),
      )
      .pipe(
        Effect.catchTag("SourceHandlerError", (error) =>
          Effect.logWarning(
            "Could not ask for the merged pull request's refresh; polling reads it",
            {
              repository,
              pullRequest,
              reason: error.reason,
              message: error.message,
            },
          ),
        ),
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
 * mergeable pull request with passed checks, no queued or running Attempt on its Task, and no release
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
      pullRequest: GitHubItemNumber,
      head: Option.Option<CommitSha>,
    ) => Effect.Effect<PullRequestMergeCheckView, MergeCheckError>;
    /**
     * Merges the pull request at the head that the member read, records the merge for its Task,
     * deletes the head branch when it belongs to the repository, and hints a refresh of the pull
     * request. Fails with `MergeRefusedError` for any refusal of `check` and when the method isn't
     * the one that the member confirmed, and with `GitHubMergeRefusedError` when GitHub refuses the
     * merge.
     */
    readonly merge: (
      instance: LoadedInstance,
      merge: PullRequestMerge,
    ) => Effect.Effect<PullRequestMergedView, MergeError>;
  }
>()("@usine/orchestrator/operator/merge/merger/PullRequestMerger") {
  static readonly layer = Layer.effect(PullRequestMerger, makeMerger);
}
