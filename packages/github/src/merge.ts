import type { GitHubItemNumber } from "./item.ts";
import { MergeMethod } from "@usine/core/merge";
import { CommitSha, type RepositoryName, splitRepositoryName } from "@usine/core/repository";
import { type Brand, Clock, Context, Effect, Layer, Option, Schema } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { GitHubIdentity } from "./identity/identity.ts";
import type { GitHubError } from "./error.ts";
import { queryGraphql } from "./graphql.ts";
import { ciRollupState, STATUS_CHECK_ROLLUP_FIELDS, StatusCheckRollup } from "./ci-rollup.ts";
import {
  branchHead,
  checksState,
  mergeability,
  PULL_REQUEST_HEAD_FIELDS,
  PullRequestHeadFields,
  pullRequestState,
} from "./pull-request-head.ts";
import { API_ROOT, authorized, invalidResponse, statusError, transportError } from "./http.ts";

/** What usine reads of a pull request and its repository before it merges the pull request. */
export class MergeCandidate extends Schema.Class<
  MergeCandidate,
  Brand.Brand<"@usine/github/merge/MergeCandidate">
>("@usine/github/MergeCandidate")({
  state: Schema.Literals(["open", "closed", "merged"]),
  draft: Schema.Boolean,
  /** The name of the head branch, such as `changeset-release/main`. */
  headBranch: Schema.String,
  head: CommitSha,
  /**
   * The commit at the tip of the head branch. It differs from `head` while GitHub hasn't caught up
   * with a push to the branch.
   */
  branchHead: CommitSha,
  /** Whether the head branch is in another repository, such as a fork. */
  crossRepository: Schema.Boolean,
  /** Whether GitHub can merge the head into the base: `unknown` while GitHub computes it. */
  mergeable: Schema.Literals(["mergeable", "conflicting", "unknown"]),
  /**
   * The combined state of the checks and commit statuses on the head without the check runs that
   * usine posted, or `none` when none has reported.
   */
  checks: Schema.Literals(["none", "pending", "success", "failure"]),
  /** The merge methods that the repository allows. */
  methods: Schema.Array(MergeMethod),
  /** Whether GitHub deletes the head branch after a merge. */
  deleteBranchOnMerge: Schema.Boolean,
}) {}

/** GitHub refused the merge, such as for a head that moved or a branch protection rule. */
export class GitHubMergeRefusedError extends Schema.TaggedError<
  GitHubMergeRefusedError,
  Brand.Brand<"@usine/github/merge/GitHubMergeRefusedError">
>("@usine/github/GitHubMergeRefusedError")("GitHubMergeRefusedError", {
  status: Schema.Int,
  /** GitHub's reason, such as `Head branch was modified. Review and try the merge again.` */
  message: Schema.NonEmptyString,
}) {}

const MergeState = Schema.Struct({
  repository: Schema.NullOr(
    Schema.Struct({
      mergeCommitAllowed: Schema.Boolean,
      squashMergeAllowed: Schema.Boolean,
      rebaseMergeAllowed: Schema.Boolean,
      deleteBranchOnMerge: Schema.Boolean,
      pullRequest: Schema.NullOr(
        Schema.Struct({
          ...PullRequestHeadFields,
          isDraft: Schema.Boolean,
          headRefName: Schema.String,
          isCrossRepository: Schema.Boolean,
          statusCheckRollup: Schema.NullOr(StatusCheckRollup),
        }),
      ),
    }),
  ),
});
const MERGE_STATE_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed deleteBranchOnMerge
    pullRequest(number: $number) {
      ${PULL_REQUEST_HEAD_FIELDS}
      isDraft headRefName isCrossRepository
      ${STATUS_CHECK_ROLLUP_FIELDS}
    }
  }
}`;

const Merged = Schema.Struct({ sha: CommitSha });
const ErrorBody = Schema.Struct({ message: Schema.NonEmptyString });
const Branch = Schema.Struct({
  commit: Schema.Struct({ sha: CommitSha }),
  protected: Schema.Boolean,
});
const BranchUse = Schema.Struct({
  repository: Schema.NullOr(
    Schema.Struct({
      defaultBranchRef: Schema.NullOr(Schema.Struct({ name: Schema.String })),
      pullRequests: Schema.Struct({ totalCount: Schema.Int }),
    }),
  ),
});
const BRANCH_USE_QUERY = `query($owner: String!, $name: String!, $branch: String!) {
  repository(owner: $owner, name: $name) {
    defaultBranchRef { name }
    pullRequests(baseRefName: $branch, states: [OPEN]) { totalCount }
  }
}`;

const repositoryPath = (repository: RepositoryName) => {
  const { owner, name } = splitRepositoryName(repository);
  return `${API_ROOT}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
};

/**
 * The service that merges pull requests with the GitHub identity's token, which needs
 * `contents: write` and `pull_requests: write`.
 */
export class GitHubMerges extends Context.Service<
  GitHubMerges,
  {
    /** Reads the state, head, mergeability, and checks of a pull request, and how it can merge. */
    readonly candidate: (
      repository: RepositoryName,
      pullRequest: GitHubItemNumber,
    ) => Effect.Effect<MergeCandidate, GitHubError>;
    /**
     * Merges the pull request with `method` while its head is `head`, and returns the commit that
     * the merge made on the base. Fails with `GitHubMergeRefusedError` when GitHub refuses the
     * merge, such as when the head moved or a branch protection rule blocks it.
     */
    readonly merge: (
      repository: RepositoryName,
      pullRequest: GitHubItemNumber,
      head: CommitSha,
      method: MergeMethod,
    ) => Effect.Effect<CommitSha, GitHubError | GitHubMergeRefusedError>;
    /**
     * Deletes the branch `branch` while its tip is `head`. Returns `false`, and keeps the branch,
     * when it no longer exists, points at another commit, is the default branch, is protected, or
     * is the base of an open pull request, since GitHub closes the pull requests on a deleted base.
     */
    readonly deleteBranch: (
      repository: RepositoryName,
      branch: string,
      head: CommitSha,
    ) => Effect.Effect<boolean, GitHubError>;
  }
>()("@usine/github/merge/GitHubMerges") {
  /** Merges through the HTTP client with the GitHub identity's token. */
  static readonly layer: Layer.Layer<GitHubMerges, never, GitHubIdentity | HttpClient.HttpClient> =
    Layer.effect(
      GitHubMerges,
      Effect.gen(function* () {
        const identity = yield* GitHubIdentity;
        const http = yield* HttpClient.HttpClient;
        return {
          candidate: Effect.fn("GitHubMerges.candidate")(function* (
            repository: RepositoryName,
            pullRequest: GitHubItemNumber,
          ) {
            yield* Effect.annotateCurrentSpan({ repository, pullRequest });
            const { owner, name } = splitRepositoryName(repository);
            const token = yield* identity.token;
            const data = yield* queryGraphql(
              http,
              token,
              "read-merge-state",
              MERGE_STATE_QUERY,
              { owner, name, number: pullRequest },
              MergeState,
            );
            const found = data.repository;
            const pr = found?.pullRequest;
            if (found === null || found === undefined || pr === null || pr === undefined)
              return yield* invalidResponse(
                "read-merge-state",
                `Pull request ${repository}#${pullRequest} is unavailable`,
              );
            const rollup = yield* ciRollupState(
              { http, identity },
              token,
              { owner, name },
              pr.headRefOid,
              pr.statusCheckRollup,
            );
            const methods: Array<MergeMethod> = [];
            if (found.mergeCommitAllowed) methods.push("merge");
            if (found.squashMergeAllowed) methods.push("squash");
            if (found.rebaseMergeAllowed) methods.push("rebase");
            return MergeCandidate.make({
              state: pullRequestState(pr),
              draft: pr.isDraft,
              headBranch: pr.headRefName,
              head: pr.headRefOid,
              branchHead: branchHead(pr),
              crossRepository: pr.isCrossRepository,
              mergeable: mergeability(pr),
              checks: checksState(rollup),
              methods,
              deleteBranchOnMerge: found.deleteBranchOnMerge,
            });
          }),
          merge: Effect.fn("GitHubMerges.merge")(function* (
            repository: RepositoryName,
            pullRequest: GitHubItemNumber,
            head: CommitSha,
            method: MergeMethod,
          ) {
            yield* Effect.annotateCurrentSpan({ repository, pullRequest, head, method });
            const token = yield* identity.token;
            const response = yield* http
              .execute(
                HttpClientRequest.put(
                  `${repositoryPath(repository)}/pulls/${pullRequest}/merge`,
                ).pipe(
                  HttpClientRequest.bodyJsonUnsafe({ sha: head, merge_method: method }),
                  authorized(token.value),
                ),
              )
              .pipe(Effect.mapError((error) => transportError("merge-pull-request", error)));
            // GitHub answers 405 for a pull request that can't merge, 409 for a head that moved,
            // and 422 for a merge method that the repository doesn't allow.
            if (response.status === 405 || response.status === 409 || response.status === 422) {
              const reason = yield* response.json.pipe(
                Effect.map(Schema.decodeUnknownOption(ErrorBody)),
                Effect.map(Option.map(({ message }) => message)),
                Effect.catch(() => Effect.succeedNone),
              );
              const message = Option.getOrElse(
                reason,
                () => `GitHub refused the merge with HTTP status ${response.status}`,
              );
              yield* Effect.logInfo("GitHub refused the merge", {
                repository,
                pullRequest,
                status: response.status,
                message,
              });
              return yield* GitHubMergeRefusedError.make({ status: response.status, message });
            }
            if (response.status !== 200) {
              const now = yield* Clock.currentTimeMillis;
              return yield* statusError("merge-pull-request", response, now);
            }
            const { sha } = yield* HttpClientResponse.schemaBodyJson(Merged)(response).pipe(
              Effect.mapError((error) => invalidResponse("merge-pull-request", error.message)),
            );
            yield* Effect.logInfo("Merged a pull request", {
              repository,
              pullRequest,
              head,
              method,
              sha,
            });
            return sha;
          }),
          deleteBranch: Effect.fn("GitHubMerges.deleteBranch")(function* (
            repository: RepositoryName,
            branch: string,
            head: CommitSha,
          ) {
            yield* Effect.annotateCurrentSpan({ repository, branch, head });
            const { owner, name } = splitRepositoryName(repository);
            const token = yield* identity.token;
            const use = yield* queryGraphql(
              http,
              token,
              "delete-branch",
              BRANCH_USE_QUERY,
              { owner, name, branch },
              BranchUse,
            );
            if (use.repository?.defaultBranchRef?.name === branch) {
              yield* Effect.logInfo("The merged branch is the default branch; it stays", {
                repository,
                branch,
              });
              return false;
            }
            const bases = use.repository?.pullRequests.totalCount ?? 0;
            if (bases > 0) {
              yield* Effect.logInfo(
                "The merged branch is the base of open pull requests; it stays",
                {
                  repository,
                  branch,
                  pullRequests: bases,
                },
              );
              return false;
            }
            const ref = branch.split("/").map(encodeURIComponent).join("/");
            const read = yield* http
              .execute(
                HttpClientRequest.get(`${repositoryPath(repository)}/branches/${ref}`).pipe(
                  authorized(token.value),
                ),
              )
              .pipe(Effect.mapError((error) => transportError("delete-branch", error)));
            if (read.status === 404) {
              yield* Effect.logInfo("The branch was already deleted", { repository, branch });
              return false;
            }
            if (read.status !== 200) {
              const now = yield* Clock.currentTimeMillis;
              return yield* statusError("delete-branch", read, now);
            }
            const found = yield* HttpClientResponse.schemaBodyJson(Branch)(read).pipe(
              Effect.mapError((error) => invalidResponse("delete-branch", error.message)),
            );
            if (found.protected) {
              yield* Effect.logInfo("The merged branch is protected; it stays", {
                repository,
                branch,
              });
              return false;
            }
            const tip = found.commit.sha;
            if (tip !== head) {
              yield* Effect.logInfo("The branch moved past the merged head; it stays", {
                repository,
                branch,
                head,
                tip,
              });
              return false;
            }
            const response = yield* http
              .execute(
                HttpClientRequest.delete(
                  `${repositoryPath(repository)}/git/refs/heads/${ref}`,
                ).pipe(authorized(token.value)),
              )
              .pipe(Effect.mapError((error) => transportError("delete-branch", error)));
            // GitHub answers 422 for a reference that doesn't exist.
            if (response.status === 404 || response.status === 422) {
              yield* Effect.logInfo("The branch was already deleted", { repository, branch });
              return false;
            }
            if (response.status !== 204) {
              const now = yield* Clock.currentTimeMillis;
              return yield* statusError("delete-branch", response, now);
            }
            yield* Effect.logInfo("Deleted the merged branch", { repository, branch });
            return true;
          }),
        };
      }),
    );
}
