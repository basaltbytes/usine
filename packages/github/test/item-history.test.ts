import { jsonKey } from "@usine/core/json-key";
import { assert, describe, it } from "@effect/vitest";
import { AgentName, githubSignature } from "@usine/core/agent";
import { GitHubItemNumber } from "../src/item.ts";
import { OperatorLogin } from "@usine/core/operator";
import { BotLogin } from "@usine/core/worker";
import { RepositoryName } from "@usine/core/repository";
import { DateTime, Effect, Layer, Option, Redacted, Schema } from "effect";
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http";
import { GitHubApp } from "../src/github-app.ts";
import { appIdentityLayer } from "../src/identity/app.ts";
import { InstallationToken, InstallationWide } from "../src/installation.ts";
import { GitHubItemHistory } from "../src/item-history.ts";

const repository = RepositoryName.make("basaltbytes/usine");
const appLayer = Layer.succeed(GitHubApp)({
  installation: Effect.die("the caller selects the actor"),
  repositories: Effect.die("unused installation repositories"),
  installationToken: Effect.succeed(
    InstallationToken.make({
      value: Redacted.make("history-token"),
      expiresAt: DateTime.makeUnsafe("2026-10-16T22:00:00Z"),
      scope: InstallationWide.make(),
    }),
  ),
  botAccount: Effect.die("not used by history tests"),
  projectAccess: () => Effect.die("not used by history tests"),
  installationUrl: Effect.die("unused installation URL"),
  configureWebhook: () => Effect.die("unused webhook configuration"),
  deliveries: () => Effect.die("unused webhook deliveries"),
  workerToken: () => Effect.die("not used by history tests"),
});

const historyLayer = (client: HttpClient.HttpClient) =>
  GitHubItemHistory.layer.pipe(
    Layer.provide(appIdentityLayer.pipe(Layer.provide(appLayer))),
    Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
  );

const TimelineRequest = Schema.Struct({
  variables: Schema.Struct({
    number: Schema.Int,
    since: Schema.String,
    after: Schema.NullOr(Schema.String),
  }),
});

const variablesOf = (request: HttpClientRequest.HttpClientRequest) =>
  Effect.gen(function* () {
    if (request.body._tag !== "Uint8Array") return assert.fail("missing JSON body");
    return (yield* Schema.decodeEffect(Schema.fromJsonString(TimelineRequest))(
      new TextDecoder().decode(request.body.body),
    )).variables;
  });

const respond = (request: HttpClientRequest.HttpClientRequest, body: Schema.Json) =>
  HttpClientResponse.fromWeb(
    request,
    new Response(jsonKey(body), {
      headers: { "content-type": "application/json" },
    }),
  );

const label = (name: string, color: string) => ({ name, color, description: null });
const page = (nodes: ReadonlyArray<Schema.Json>, endCursor: string | null) => ({
  data: {
    repository: {
      issueOrPullRequest: {
        timelineItems: { pageInfo: { hasNextPage: endCursor !== null, endCursor }, nodes },
      },
    },
  },
});

describe("GitHubItemHistory", () => {
  it.effect(
    "returns only a worker bot's changes across pages, excluding other bots and users",
    () => {
      const login = "exe-dev-github-integration";
      const app = { __typename: "Bot", login };
      const requests: Array<HttpClientRequest.HttpClientRequest> = [];
      const client = HttpClient.make((request) =>
        Effect.gen(function* () {
          requests.push(request);
          const { after } = yield* variablesOf(request);
          if (after === null)
            return respond(
              request,
              page(
                [
                  {
                    __typename: "LabeledEvent",
                    createdAt: "2026-10-15T19:28:13Z",
                    actor: { __typename: "User", login },
                    label: label("ready-for-agent", "1f883d"),
                  },
                  {
                    __typename: "UnlabeledEvent",
                    createdAt: "2026-10-15T19:31:31Z",
                    actor: app,
                    label: label("ready-for-agent", "1f883d"),
                  },
                  {
                    __typename: "LabeledEvent",
                    createdAt: "2026-10-15T19:31:31Z",
                    actor: app,
                    label: {
                      name: "Agent-In-Progress",
                      color: "FBCA04",
                      description: "An usine development run is working this issue",
                    },
                  },
                  {
                    __typename: "IssueComment",
                    createdAt: "2026-10-15T19:40:00Z",
                    url: "https://github.com/basaltbytes/usine/issues/247#issuecomment-1",
                    author: { __typename: "Bot", login: "balade-dev" },
                  },
                ],
                "cursor-1",
              ),
            );
          return respond(
            request,
            page(
              [
                {
                  __typename: "IssueComment",
                  createdAt: "2026-10-15T19:55:08Z",
                  url: "https://github.com/basaltbytes/usine/issues/247#issuecomment-6201011438",
                  author: app,
                },
                {
                  __typename: "PullRequestReview",
                  createdAt: "2026-10-15T19:55:09Z",
                  submittedAt: null,
                  url: "https://github.com/basaltbytes/usine/pull/247#pullrequestreview-1",
                  state: "PENDING",
                  author: app,
                },
                {
                  __typename: "PullRequestReview",
                  createdAt: "2026-10-15T19:55:09Z",
                  submittedAt: "2026-10-15T19:55:10Z",
                  url: "https://github.com/basaltbytes/usine/pull/247#pullrequestreview-2",
                  state: "CHANGES_REQUESTED",
                  author: app,
                },
                {
                  __typename: "LabeledEvent",
                  createdAt: "2026-10-15T19:56:00Z",
                  actor: null,
                  label: label("ghost", "ededed"),
                },
              ],
              null,
            ),
          );
        }).pipe(
          Effect.mapError(
            (cause) =>
              new HttpClientError.HttpClientError({
                reason: new HttpClientError.EncodeError({ request: request, cause }),
              }),
          ),
        ),
      );

      return Effect.gen(function* () {
        const history = yield* GitHubItemHistory;
        const changes = yield* history.writerChanges(
          repository,
          GitHubItemNumber.make(247),
          DateTime.makeUnsafe("2026-10-15T19:30:39Z"),
          BotLogin.make(`${login}[bot]`),
        );
        assert.deepStrictEqual(
          changes.map((change) => [change._tag, DateTime.formatIso(change.at)]),
          [
            ["LabelRemoved", "2026-10-15T19:31:31.000Z"],
            ["LabelAdded", "2026-10-15T19:31:31.000Z"],
            ["Commented", "2026-10-15T19:55:08.000Z"],
            ["Reviewed", "2026-10-15T19:55:10.000Z"],
          ],
        );
        const added = changes[1];
        assert(added?._tag === "LabelAdded");
        assert.strictEqual(added.label.name, "Agent-In-Progress");
        assert.strictEqual(added.label.color, "FBCA04");
        assert.deepStrictEqual(
          added.label.description,
          Option.some("An usine development run is working this issue"),
        );
        const decodedValue1 = yield* Effect.forEach(requests, variablesOf);
        assert.deepStrictEqual(decodedValue1, [
          { number: 247, since: "2026-10-15T19:30:39.000Z", after: null },
          { number: 247, since: "2026-10-15T19:30:39.000Z", after: "cursor-1" },
        ]);
      }).pipe(Effect.provide(historyLayer(client)));
    },
  );

  /** Returns a client that serves `pages` timeline pages, each with one bot label event. */
  const pagedClient = (pages: number, requests: Array<HttpClientRequest.HttpClientRequest>) =>
    HttpClient.make((request) =>
      Effect.sync(() => {
        requests.push(request);
        const served = requests.length;
        return respond(
          request,
          page(
            [
              {
                __typename: "LabeledEvent",
                createdAt: "2026-10-15T19:31:31Z",
                actor: { __typename: "Bot", login: "usine-phildl" },
                label: label(`page-${served}`, "ededed"),
              },
            ],
            served < pages ? `cursor-${served}` : null,
          ),
        );
      }),
    );

  const readTimeline = Effect.gen(function* () {
    const history = yield* GitHubItemHistory;
    return yield* history.writerChanges(
      repository,
      GitHubItemNumber.make(247),
      DateTime.makeUnsafe("2026-10-15T19:30:39Z"),
      BotLogin.make("usine-phildl[bot]"),
    );
  });

  it.effect("reads a timeline of ten pages", () => {
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];
    return Effect.gen(function* () {
      const changes = yield* readTimeline;
      assert.strictEqual(changes.length, 10);
      assert.strictEqual(requests.length, 10);
    }).pipe(Effect.provide(historyLayer(pagedClient(10, requests))));
  });

  it.effect("stops after ten pages of a longer timeline with a too-long error", () => {
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];
    return Effect.gen(function* () {
      const failure = yield* Effect.flip(readTimeline);
      assert(failure._tag === "GitHubTimelineTooLongError");
      assert.strictEqual(failure.pages, 10);
      assert.strictEqual(failure.item, 247);
      assert.include(failure.message, "has more than 10 pages");
      assert.strictEqual(requests.length, 10);
    }).pipe(Effect.provide(historyLayer(pagedClient(11, requests))));
  });

  it.effect(
    "returns a user writer's label changes, and only the comments and reviews that an Agent signed",
    () => {
      const operator = { __typename: "User", login: "octocat" };
      const signed = `Done.\n\n${githubSignature(AgentName.make("developer"))}\n`;
      const queries: Array<string> = [];
      const client = HttpClient.make((request) =>
        Effect.sync(() => {
          if (request.body._tag !== "Uint8Array") return assert.fail("missing JSON body");
          queries.push(new TextDecoder().decode(request.body.body));
          return respond(
            request,
            page(
              [
                {
                  __typename: "LabeledEvent",
                  createdAt: "2026-10-15T19:31:31Z",
                  actor: operator,
                  label: label("agent-in-progress", "FBCA04"),
                },
                {
                  __typename: "LabeledEvent",
                  createdAt: "2026-10-15T19:31:32Z",
                  actor: { __typename: "Bot", login: "octocat" },
                  label: label("bot-label", "ededed"),
                },
                {
                  __typename: "IssueComment",
                  createdAt: "2026-10-15T19:40:00Z",
                  url: "https://github.com/basaltbytes/usine/pull/247#issuecomment-1",
                  author: operator,
                  body: "I'll take a look myself.",
                },
                {
                  __typename: "IssueComment",
                  createdAt: "2026-10-15T19:41:00Z",
                  url: "https://github.com/basaltbytes/usine/pull/247#issuecomment-2",
                  author: operator,
                  body: signed,
                },
                {
                  __typename: "IssueComment",
                  createdAt: "2026-10-15T19:42:00Z",
                  url: "https://github.com/basaltbytes/usine/pull/247#issuecomment-3",
                  author: { __typename: "User", login: "someone-else" },
                  body: signed,
                },
                {
                  __typename: "PullRequestReview",
                  createdAt: "2026-10-15T19:43:00Z",
                  submittedAt: "2026-10-15T19:43:01Z",
                  url: "https://github.com/basaltbytes/usine/pull/247#pullrequestreview-1",
                  state: "COMMENTED",
                  author: operator,
                  body: signed,
                },
                {
                  __typename: "PullRequestReview",
                  createdAt: "2026-10-15T19:44:00Z",
                  submittedAt: "2026-10-15T19:44:01Z",
                  url: "https://github.com/basaltbytes/usine/pull/247#pullrequestreview-2",
                  state: "APPROVED",
                  author: operator,
                  body: "",
                },
              ],
              null,
            ),
          );
        }),
      );
      return Effect.gen(function* () {
        const history = yield* GitHubItemHistory;
        const changes = yield* history.writerChanges(
          repository,
          GitHubItemNumber.make(247),
          DateTime.makeUnsafe("2026-10-15T19:30:39Z"),
          OperatorLogin.make("octocat"),
        );
        assert.deepStrictEqual(
          changes.map((change) => [change._tag, DateTime.formatIso(change.at)]),
          [
            ["LabelAdded", "2026-10-15T19:31:31.000Z"],
            ["Commented", "2026-10-15T19:41:00.000Z"],
            ["Reviewed", "2026-10-15T19:43:01.000Z"],
          ],
        );
        // Only a user writer's query reads the bodies, where the signatures are.
        assert.lengthOf(queries, 1);
        assert.include(queries[0], "author { __typename login } body }");
      }).pipe(Effect.provide(historyLayer(client)));
    },
  );

  it.effect("reads no comment or review bodies for a bot writer", () => {
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];
    return Effect.gen(function* () {
      yield* readTimeline;
      const [request] = requests;
      assert(request !== undefined && request.body._tag === "Uint8Array");
      assert.notInclude(new TextDecoder().decode(request.body.body), " body ");
    }).pipe(Effect.provide(historyLayer(pagedClient(1, requests))));
  });

  it.effect("reports an Item the repository no longer has as not found", () => {
    const client = HttpClient.make((request) =>
      Effect.succeed(
        respond(request, {
          data: { repository: { issueOrPullRequest: null } },
          errors: [{ type: "NOT_FOUND", message: "Could not resolve to an issue or pull request" }],
        }),
      ),
    );
    return Effect.gen(function* () {
      const history = yield* GitHubItemHistory;
      const failure = yield* history
        .writerChanges(
          repository,
          GitHubItemNumber.make(999),
          DateTime.makeUnsafe("2026-10-15T19:30:39Z"),
          BotLogin.make("usine-phildl[bot]"),
        )
        .pipe(Effect.flip);
      assert.strictEqual(failure._tag, "GitHubItemNotFoundError");
    }).pipe(Effect.provide(historyLayer(client)));
  });
});
