import type { ItemNumber } from "@usine/core/item";
import { MergeMethod } from "@usine/core/merge";
import { CommitSha, type RepositoryName, splitRepositoryName } from "@usine/core/repository";
import { type Brand, Clock, Context, Effect, Layer, Option, Schema } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { GitHubApp } from "./github-app.ts";
import type { GitHubAppError } from "./error.ts";
import { queryGraphql } from "./graphql.ts";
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
  /** Whether the head branch is in another repository, such as a fork. */
  crossRepository: Schema.Boolean,
  /** Whether GitHub can merge the head into the base: `unknown` while GitHub computes it. */
  mergeable: Schema.Literals(["mergeable", "conflicting", "unknown"]),
  /**
   * The combined state of the checks and commit statuses on the head, the check runs that usine
   * posted included, or `none` when none has reported.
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
          state: Schema.Literals(["OPEN", "CLOSED", "MERGED"]),
          isDraft: Schema.Boolean,
          headRefName: Schema.String,
          headRefOid: CommitSha,
          isCrossRepository: Schema.Boolean,
          mergeable: Schema.Literals(["MERGEABLE", "CONFLICTING", "UNKNOWN"]),
          statusCheckRollup: Schema.NullOr(Schema.Struct({ state: Schema.String })),
        }),
      ),
    }),
  ),
});
const MERGE_STATE_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed deleteBranchOnMerge
    pullRequest(number: $number) {
      state isDraft headRefName headRefOid isCrossRepository mergeable
      statusCheckRollup { state }
    }
  }
}`;

const Merged = Schema.Struct({ sha: CommitSha });
const ErrorBody = Schema.Struct({ message: Schema.NonEmptyString });

/** Returns GitHub's rollup state in usine's terms. */
const checksOf = (rollup: { readonly state: string } | null) => {
  if (rollup === null) return "none";
  switch (rollup.state) {
    case "SUCCESS":
      return "success";
    case "FAILURE":
    case "ERROR":
      return "failure";
    default:
      return "pending";
  }
};

const repositoryPath = (repository: RepositoryName) => {
  const { owner, name } = splitRepositoryName(repository);
  return `${API_ROOT}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
};

/**
 * The service that merges pull requests with the App installation token, which needs
 * `contents: write` and `pull_requests: write`.
 */
export class GitHubMerges extends Context.Service<
  GitHubMerges,
  {
    /** Reads the state, head, mergeability, and checks of a pull request, and how it can merge. */
    readonly candidate: (
      repository: RepositoryName,
      pullRequest: ItemNumber,
    ) => Effect.Effect<MergeCandidate, GitHubAppError>;
    /**
     * Merges the pull request with `method` while its head is `head`, and returns the commit that
     * the merge made on the base. Fails with `GitHubMergeRefusedError` when GitHub refuses the
     * merge, such as when the head moved or a branch protection rule blocks it.
     */
    readonly merge: (
      repository: RepositoryName,
      pullRequest: ItemNumber,
      head: CommitSha,
      method: MergeMethod,
    ) => Effect.Effect<CommitSha, GitHubAppError | GitHubMergeRefusedError>;
    /** Deletes the branch `branch`. Returns `false` when it no longer exists. */
    readonly deleteBranch: (
      repository: RepositoryName,
      branch: string,
    ) => Effect.Effect<boolean, GitHubAppError>;
  }
>()("@usine/github/merge/GitHubMerges") {
  /** Merges through the HTTP client with the App's shared token. */
  static readonly layer: Layer.Layer<GitHubMerges, never, GitHubApp | HttpClient.HttpClient> =
    Layer.effect(
      GitHubMerges,
      Effect.gen(function* () {
        const app = yield* GitHubApp;
        const http = yield* HttpClient.HttpClient;
        return {
          candidate: Effect.fn("GitHubMerges.candidate")(function* (
            repository: RepositoryName,
            pullRequest: ItemNumber,
          ) {
            yield* Effect.annotateCurrentSpan({ repository, pullRequest });
            const { owner, name } = splitRepositoryName(repository);
            const token = yield* app.installationToken;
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
            const methods: Array<MergeMethod> = [];
            if (found.mergeCommitAllowed) methods.push("merge");
            if (found.squashMergeAllowed) methods.push("squash");
            if (found.rebaseMergeAllowed) methods.push("rebase");
            return MergeCandidate.make({
              state: pr.state === "OPEN" ? "open" : pr.state === "MERGED" ? "merged" : "closed",
              draft: pr.isDraft,
              headBranch: pr.headRefName,
              head: pr.headRefOid,
              crossRepository: pr.isCrossRepository,
              mergeable:
                pr.mergeable === "MERGEABLE"
                  ? "mergeable"
                  : pr.mergeable === "CONFLICTING"
                    ? "conflicting"
                    : "unknown",
              checks: checksOf(pr.statusCheckRollup),
              methods,
              deleteBranchOnMerge: found.deleteBranchOnMerge,
            });
          }),
          merge: Effect.fn("GitHubMerges.merge")(function* (
            repository: RepositoryName,
            pullRequest: ItemNumber,
            head: CommitSha,
            method: MergeMethod,
          ) {
            yield* Effect.annotateCurrentSpan({ repository, pullRequest, head, method });
            const token = yield* app.installationToken;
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
          ) {
            yield* Effect.annotateCurrentSpan({ repository, branch });
            const token = yield* app.installationToken;
            const ref = branch.split("/").map(encodeURIComponent).join("/");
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
