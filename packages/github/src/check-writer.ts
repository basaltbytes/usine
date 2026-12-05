import { CheckRunId, type CheckRunName, CheckRunState } from "@usine/core/check-run";
import { CommitSha, RepositoryName, splitRepositoryName } from "@usine/core/repository";
import { type Brand, Clock, Context, DateTime, Effect, Layer, Option, Schema } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { GitHubApp } from "./github-app.ts";
import type { GitHubAppError, GitHubOperation } from "./error.ts";
import { API_ROOT, authorized, invalidResponse, statusError, transportError } from "./http.ts";

/** The state, text, and link that a check run shows on GitHub. */
export class CheckRunReport extends Schema.Class<
  CheckRunReport,
  Brand.Brand<"@usine/github/check-writer/CheckRunReport">
>("@usine/github/CheckRunReport")({
  /** `in_progress`, or the conclusion of a completed check run. */
  state: CheckRunState,
  /** The output title, at most 255 characters. */
  title: Schema.NonEmptyString.check(Schema.isMaxLength(255)),
  /** The output summary, in Markdown. */
  summary: Schema.NonEmptyString,
  /** The page that the check run's Details link opens, or `None` for no link. */
  detailsUrl: Schema.Option(Schema.URL),
}) {}

const CreatedCheckRun = Schema.Struct({ id: CheckRunId });

/** Returns the request body fields that `report` sets, completed at `now` unless in progress. */
const reportBody = (report: CheckRunReport, now: DateTime.Utc) => ({
  ...(report.state === "in_progress"
    ? { status: "in_progress" }
    : {
        status: "completed",
        conclusion: report.state,
        completed_at: DateTime.formatIso(now),
      }),
  ...Option.match(report.detailsUrl, {
    onNone: () => ({}),
    onSome: (url) => ({ details_url: url.href }),
  }),
  output: { title: report.title, summary: report.summary },
});

const checkRunsUrl = (repository: RepositoryName): string => {
  const { name, owner } = splitRepositoryName(repository);
  return `${API_ROOT}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/check-runs`;
};

/**
 * The service that posts check runs with the App installation token, which needs
 * `checks: write`. GitHub refuses the requests of an installation that withholds it.
 */
export class GitHubCheckWriter extends Context.Service<
  GitHubCheckWriter,
  {
    /** Creates the check run `name` on `head` in the state of `report` and returns its ID. */
    readonly create: (
      repository: RepositoryName,
      head: CommitSha,
      name: CheckRunName,
      report: CheckRunReport,
    ) => Effect.Effect<CheckRunId, GitHubAppError>;
    /** Sets the check run `checkRunId` to the state of `report`. */
    readonly update: (
      repository: RepositoryName,
      checkRunId: CheckRunId,
      report: CheckRunReport,
    ) => Effect.Effect<void, GitHubAppError>;
  }
>()("@usine/github/check-writer/GitHubCheckWriter") {
  /** Posts check runs through the HTTP client with the App's shared token. */
  static readonly layer: Layer.Layer<GitHubCheckWriter, never, GitHubApp | HttpClient.HttpClient> =
    Layer.effect(
      GitHubCheckWriter,
      Effect.gen(function* () {
        const app = yield* GitHubApp;
        const http = yield* HttpClient.HttpClient;
        const send = Effect.fn("GitHubCheckWriter.send")(function* (
          operation: GitHubOperation,
          request: HttpClientRequest.HttpClientRequest,
        ) {
          const token = yield* app.installationToken;
          const response = yield* http
            .execute(request.pipe(authorized(token.value)))
            .pipe(Effect.mapError((error) => transportError(operation, error)));
          if (response.status < 200 || response.status >= 300) {
            const now = yield* Clock.currentTimeMillis;
            return yield* statusError(operation, response, now);
          }
          return response;
        });
        return {
          create: Effect.fn("GitHubCheckWriter.create")(function* (
            repository: RepositoryName,
            head: CommitSha,
            name: CheckRunName,
            report: CheckRunReport,
          ) {
            yield* Effect.annotateCurrentSpan({ repository, head, name, state: report.state });
            const now = yield* DateTime.now;
            const response = yield* send(
              "create-check-run",
              HttpClientRequest.post(checkRunsUrl(repository)).pipe(
                HttpClientRequest.bodyJsonUnsafe({
                  name,
                  head_sha: head,
                  started_at: DateTime.formatIso(now),
                  ...reportBody(report, now),
                }),
              ),
            );
            const { id } = yield* HttpClientResponse.schemaBodyJson(CreatedCheckRun)(response).pipe(
              Effect.mapError((error) => invalidResponse("create-check-run", error.message)),
            );
            yield* Effect.logInfo("Created a check run", {
              repository,
              head,
              name,
              checkRunId: id,
              state: report.state,
            });
            return id;
          }),
          update: Effect.fn("GitHubCheckWriter.update")(function* (
            repository: RepositoryName,
            checkRunId: CheckRunId,
            report: CheckRunReport,
          ) {
            yield* Effect.annotateCurrentSpan({ repository, checkRunId, state: report.state });
            const now = yield* DateTime.now;
            yield* send(
              "update-check-run",
              HttpClientRequest.patch(`${checkRunsUrl(repository)}/${checkRunId}`).pipe(
                HttpClientRequest.bodyJsonUnsafe(reportBody(report, now)),
              ),
            );
            yield* Effect.logInfo("Updated a check run", {
              repository,
              checkRunId,
              state: report.state,
            });
          }),
        };
      }),
    );
}
