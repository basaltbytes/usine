import { type RepositoryName, splitRepositoryName } from "@usine/core/repository";
import { Clock, Context, Effect, Layer, Schema } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import type { GitHubError } from "./error.ts";
import { API_ROOT, authorized, invalidResponse, statusError, transportError } from "./http.ts";
import { GitHubIdentity } from "./identity/identity.ts";
import { IssuePayload } from "./polling/payload.ts";

const issue = IssuePayload.fields;
const CreatedIssue = Schema.Struct({
  number: issue.number,
  title: issue.title,
  body: Schema.NullOr(issue.body),
  html_url: issue.url,
  created_at: issue.createdAt,
  updated_at: issue.updatedAt,
  user: issue.author,
  labels: Schema.Array(Schema.Struct({ name: Schema.NonEmptyString })),
  type: Schema.optionalKey(issue.issueType),
  milestone: issue.milestone,
  assignees: issue.assignees.fields.nodes,
});

const connection = <A>(nodes: ReadonlyArray<A>) => ({ totalCount: nodes.length, nodes });

/** The initial board snapshot. The source refresh reads label history before evaluating loops. */
const initialPayload = (created: typeof CreatedIssue.Type): IssuePayload => ({
  number: created.number,
  title: created.title,
  body: created.body ?? "",
  url: created.html_url,
  state: "OPEN",
  stateReason: null,
  createdAt: created.created_at,
  updatedAt: created.updated_at,
  closedAt: null,
  author: created.user,
  issueType: created.type ?? null,
  milestone: created.milestone,
  labels: connection(created.labels),
  labelEvents: {},
  assignees: connection(created.assignees),
  comments: connection([]),
  closedByPullRequestsReferences: connection([]),
});

interface NewIssue {
  readonly title: string;
  readonly body: string;
  readonly labels: ReadonlyArray<string>;
}

/** Publishes issues as the instance's GitHub identity. */
export class GitHubIssueWriter extends Context.Service<
  GitHubIssueWriter,
  {
    /** Sends one POST with the initial labels and returns the issue as GitHub created it. */
    readonly create: (
      repository: RepositoryName,
      input: NewIssue,
    ) => Effect.Effect<IssuePayload, GitHubError>;
  }
>()("@usine/github/issue-writer/GitHubIssueWriter") {
  static readonly layer = Layer.effect(
    GitHubIssueWriter,
    Effect.gen(function* () {
      const identity = yield* GitHubIdentity;
      const http = yield* HttpClient.HttpClient;
      return {
        create: Effect.fn("GitHubIssueWriter.create")(function* (
          repository: RepositoryName,
          { title, body, labels }: NewIssue,
        ) {
          yield* Effect.annotateCurrentSpan({ repository });
          const { name, owner } = splitRepositoryName(repository);
          const url = `${API_ROOT}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/issues`;
          const token = yield* identity.token;
          const request = HttpClientRequest.post(url).pipe(
            HttpClientRequest.bodyJsonUnsafe({ title, body, labels }),
            authorized(token.value),
          );
          const response = yield* http
            .execute(request)
            .pipe(Effect.mapError((error) => transportError("create-issue", error)));
          if (response.status !== 201) {
            const now = yield* Clock.currentTimeMillis;
            return yield* statusError("create-issue", response, now);
          }
          const created = yield* HttpClientResponse.schemaBodyJson(CreatedIssue)(response).pipe(
            Effect.mapError((error) => invalidResponse("create-issue", error.message)),
          );
          yield* Effect.logInfo("Created GitHub issue", { repository, item: created.number });
          return initialPayload(created);
        }),
      };
    }),
  );
}
