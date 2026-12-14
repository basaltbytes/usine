import { assert, it } from "@effect/vitest";
import { RepositoryName } from "@usine/core/repository";
import { DateTime, Effect, Layer, Redacted, Schema } from "effect";
import { HttpClient, type HttpClientRequest, HttpClientResponse } from "effect/http";
import { GitHubIdentity } from "../src/identity/identity.ts";
import { GitHubIssueWriter } from "../src/issue-writer.ts";
import { IssuePayload } from "../src/polling/payload.ts";

const repository = RepositoryName.make("acme/tools");
const input = { title: "Backups", body: "First line\nSecond line", labels: ["ready"] };

const writerLayer = (client: HttpClient.HttpClient) =>
  GitHubIssueWriter.layer.pipe(
    Layer.provide(
      Layer.mock(GitHubIdentity)({
        kind: "app",
        token: Effect.succeed({ value: Redacted.make("instance-token") }),
      }),
    ),
    Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
  );

it.effect("publishes the issue and lane labels together and projects GitHub's response", () =>
  Effect.gen(function* () {
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];
    const client = HttpClient.make((request) => {
      requests.push(request);
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          Response.json(
            {
              number: 7,
              title: input.title,
              body: input.body,
              html_url: "https://github.com/acme/tools/issues/7",
              created_at: "2026-09-01T22:00:00Z",
              updated_at: "2026-09-01T22:00:00Z",
              user: { login: "factory[bot]" },
              labels: [{ name: "Ready" }],
              milestone: null,
              assignees: [],
            },
            { status: 201 },
          ),
        ),
      );
    });
    const result = yield* GitHubIssueWriter.use((writer) => writer.create(repository, input)).pipe(
      Effect.provide(writerLayer(client)),
    );
    assert.strictEqual(requests.length, 1);
    const [request] = requests;
    assert(request?.body._tag === "Uint8Array");
    assert.strictEqual(request.method, "POST");
    assert.strictEqual(request.url, "https://api.github.com/repos/acme/tools/issues");
    assert.strictEqual(request.headers.authorization, "Bearer instance-token");
    const sent = yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Json))(
      new TextDecoder().decode(request.body.body),
    );
    assert.deepStrictEqual(sent, input);
    const issue = yield* Schema.decodeEffect(IssuePayload)(result);
    assert.deepStrictEqual(issue.labels.nodes, [{ name: "Ready" }]);
    assert.strictEqual(issue.author?.login, "factory[bot]");
    assert.strictEqual(issue.body, input.body);
  }),
);

it.effect("returns the reset time when GitHub refuses issue creation at the rate limit", () =>
  Effect.gen(function* () {
    const client = HttpClient.make((request) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          Response.json(
            { message: "API rate limit exceeded" },
            {
              status: 403,
              headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1800000000" },
            },
          ),
        ),
      ),
    );
    const error = yield* GitHubIssueWriter.use((writer) => writer.create(repository, input)).pipe(
      Effect.flip,
      Effect.provide(writerLayer(client)),
    );
    assert(error._tag === "GitHubRateLimitError");
    assert.strictEqual(error.operation, "create-issue");
    assert.strictEqual(DateTime.toEpochMillis(error.retryAt), 1_800_000_000_000);
  }),
);
