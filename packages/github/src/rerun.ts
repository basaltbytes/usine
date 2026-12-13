import { WorkflowRunId, type WorkflowRerun } from "@usine/core/ci";
import { canonicalRepositoryName, CommitSha, RepositoryName } from "@usine/core/repository";
import { Clock, Effect, Option, Schema } from "effect";
import { type HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { AppPermissionError } from "./access.ts";
import { GitHubApiError } from "./error.ts";
import { API_ROOT, authorized, invalidResponse, statusError, transportError } from "./http.ts";
import type { GitHubIdentity } from "./identity/identity.ts";
import { RepositoryId } from "./installation.ts";

const Run = Schema.Struct({
  id: WorkflowRunId,
  head_sha: CommitSha,
  head_branch: Schema.NullOr(Schema.String),
  head_repository: Schema.NullOr(Schema.Struct({ id: RepositoryId })),
  repository: Schema.Struct({ id: RepositoryId, full_name: RepositoryName }),
  event: Schema.String,
  pull_requests: Schema.Array(
    Schema.Struct({
      base: Schema.Struct({ repo: Schema.Struct({ id: RepositoryId }) }),
    }),
  ),
  status: Schema.String,
  run_attempt: Schema.Int.check(Schema.isGreaterThan(0)),
});
const Repository = Schema.Struct({ id: RepositoryId, default_branch: Schema.NonEmptyString });

const operation = "rerun-workflow";
const missingPermission = () =>
  AppPermissionError.make({
    missing: ["actions: write"],
    message: "Grant actions: write to the GitHub App and approve the change on its installation.",
  });

/** GitHub increments run_attempt for every rerun, including those started outside usine. */
const maxAttempts = 3;

export const workflowRerunner = (
  identity: GitHubIdentity["Service"],
  http: HttpClient.HttpClient,
) =>
  Effect.fn("GitHubChecks.rerunWorkflow")(
    function* ({ repository, workflowRunId, failedOnly }: WorkflowRerun) {
      const fields = { repository, workflowRunId, failedOnly };
      yield* Effect.annotateCurrentSpan(fields);
      const token = yield* identity.token;
      if (token.actionsWrite === false) return yield* missingPermission();
      const repoUrl = `${API_ROOT}/repos/${repository}`;
      const runUrl = `${repoUrl}/actions/runs/${workflowRunId}`;
      const send = (request: HttpClientRequest.HttpClientRequest, expected: number) =>
        Effect.gen(function* () {
          const response = yield* http
            .execute(request.pipe(authorized(token.value)))
            .pipe(Effect.mapError((error) => transportError(operation, error)));
          if (response.status === expected) return response;
          const now = yield* Clock.currentTimeMillis;
          const error = statusError(operation, response, now);
          if (identity.kind === "app" && response.status === 403 && error._tag === "GitHubApiError")
            return yield* missingPermission();
          return yield* error;
        });
      const read = <S extends Schema.Codec<unknown, unknown>>(url: string, schema: S) =>
        send(HttpClientRequest.get(url), 200).pipe(
          Effect.flatMap((response) =>
            HttpClientResponse.schemaBodyJson(schema)(response).pipe(
              Effect.mapError((error) => invalidResponse(operation, error.message)),
            ),
          ),
        );
      const refuse = (message: string) =>
        GitHubApiError.make({ operation, status: Option.none(), message });
      const run = yield* read(runUrl, Run);
      yield* Effect.annotateCurrentSpan({ head: run.head_sha, attempt: run.run_attempt });
      if (
        run.id !== workflowRunId ||
        canonicalRepositoryName(run.repository.full_name) !== canonicalRepositoryName(repository)
      )
        return yield* refuse("The workflow run does not belong to this repository.");
      // GitHub omits pull request links for forks. The event still identifies a pull request run.
      const pullRequest =
        run.event === "pull_request" ||
        run.event === "pull_request_target" ||
        run.pull_requests.some(({ base }) => base.repo.id === run.repository.id);
      if (!pullRequest) {
        const repo = yield* read(repoUrl, Repository);
        if (
          repo.id !== run.repository.id ||
          run.head_repository?.id !== repo.id ||
          run.head_branch !== repo.default_branch
        )
          return yield* refuse(
            "Only workflow runs for a pull request or the default branch can rerun.",
          );
      }
      if (run.status !== "completed")
        return yield* refuse("Wait until GitHub finishes the workflow run before rerunning it.");
      if (run.run_attempt >= maxAttempts)
        return yield* refuse(
          `Workflow run ${workflowRunId} has reached its limit of two reruns on ${run.head_sha}.`,
        );
      const action = failedOnly ? "rerun-failed-jobs" : "rerun";
      yield* send(HttpClientRequest.post(`${runUrl}/${action}`), 201);
      yield* Effect.logInfo("GitHub accepted the workflow rerun", {
        ...fields,
        head: run.head_sha,
        attempt: run.run_attempt + 1,
      });
      return run.head_sha;
    },
    Effect.tapError((error) =>
      Effect.logWarning("Workflow rerun failed", { errorTag: error._tag, message: error.message }),
    ),
  );
