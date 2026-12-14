import { WorkflowRunFacts, WorkflowRunId, type WorkflowRerun } from "@usine/core/ci";
import { CommitSha, RepositoryName } from "@usine/core/repository";
import { Clock, Effect, Option, Schema } from "effect";
import { type HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { AppPermissionError } from "./access.ts";
import {
  API_ROOT,
  authorized,
  invalidResponse,
  statusError,
  transportError,
  gitHubReason,
  appendReason,
} from "./http.ts";
import type { GitHubIdentity } from "./identity/identity.ts";
import { GitHubItemNumber } from "./item.ts";
import { RepositoryId } from "./installation.ts";

const PullRequests = Schema.Array(
  Schema.Struct({
    number: GitHubItemNumber,
    base: Schema.Struct({ repo: Schema.Struct({ id: RepositoryId }) }),
  }),
);
const Run = Schema.Struct({
  id: WorkflowRunId,
  head_sha: CommitSha,
  head_branch: Schema.NullOr(Schema.String),
  head_repository: Schema.NullOr(Schema.Struct({ id: RepositoryId })),
  repository: Schema.Struct({ id: RepositoryId, full_name: RepositoryName }),
  event: Schema.String,
  pull_requests: PullRequests,
  status: Schema.String,
  run_attempt: WorkflowRunFacts.fields.attempt,
});
const Repository = Schema.Struct({ id: RepositoryId, default_branch: Schema.NonEmptyString });

const operation = "rerun-workflow";
const missingPermission = () =>
  AppPermissionError.make({
    missing: ["actions: write"],
    message: "Grant actions: write to the GitHub App and approve the change on its installation.",
  });

export const prepareRerun = (identity: GitHubIdentity["Service"], http: HttpClient.HttpClient) =>
  Effect.fn("GitHubChecks.prepareRerun")(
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
          if (response.status !== 403 || error._tag !== "GitHubApiError") return yield* error;
          const reason = yield* gitHubReason(error, response);
          if (
            identity.kind === "app" &&
            Option.contains(reason, "Resource not accessible by integration")
          )
            return yield* missingPermission();
          return yield* appendReason(error, reason);
        });
      const read = <S extends Schema.Codec<unknown, unknown>>(url: string, schema: S) =>
        send(HttpClientRequest.get(url), 200).pipe(
          Effect.flatMap((response) =>
            HttpClientResponse.schemaBodyJson(schema)(response).pipe(
              Effect.mapError((error) => invalidResponse(operation, error.message)),
            ),
          ),
        );
      const run = yield* read(runUrl, Run);
      yield* Effect.annotateCurrentSpan({ head: run.head_sha, attempt: run.run_attempt });
      // GitHub omits pull request links for forks. The event still identifies a pull request run.
      const localNumbers = (pulls: typeof PullRequests.Type) =>
        pulls.filter(({ base }) => base.repo.id === run.repository.id).map(({ number }) => number);
      const linked = localNumbers(run.pull_requests);
      const pullRequest =
        run.event === "pull_request" || run.event === "pull_request_target" || linked.length > 0;
      const scope = Effect.gen(function* () {
        if (pullRequest) return "pull_request" as const;
        const repo = yield* read(repoUrl, Repository);
        return repo.id === run.repository.id &&
          run.head_repository?.id === repo.id &&
          run.head_branch === repo.default_branch
          ? ("default_branch" as const)
          : ("other" as const);
      });
      const action = failedOnly ? "rerun-failed-jobs" : "rerun";
      return {
        run: WorkflowRunFacts.make({
          repository: run.repository.full_name,
          workflowRunId: run.id,
          head: run.head_sha,
          completed: run.status === "completed",
          attempt: run.run_attempt,
          scope: yield* scope,
        }),
        pullRequests:
          pullRequest && linked.length === 0
            ? Effect.map(
                read(`${repoUrl}/commits/${run.head_sha}/pulls`, PullRequests),
                localNumbers,
              )
            : Effect.succeed(linked),
        submit: send(HttpClientRequest.post(`${runUrl}/${action}`), 201).pipe(
          Effect.andThen(
            Effect.logInfo("GitHub accepted the workflow rerun", {
              ...fields,
              head: run.head_sha,
              attempt: run.run_attempt + 1,
            }),
          ),
          Effect.tapError((error) =>
            Effect.logWarning("GitHub refused the workflow rerun", {
              ...fields,
              errorTag: error._tag,
              message: error.message,
            }),
          ),
          Effect.withSpan("GitHubChecks.submitRerun", { attributes: fields }),
        ),
      };
    },
    Effect.tapError((error) =>
      Effect.logWarning("Workflow rerun failed", { errorTag: error._tag, message: error.message }),
    ),
  );
