import { jsonKey } from "@usine/core/json-key";
import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { GitHubItemNumber } from "../src/item.ts";
import { RepositoryName } from "@usine/core/repository";
import { Clock, DateTime, Effect, Fiber, Layer, Option, Schema } from "effect";
import { TestClock } from "effect/testing";
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http";
import { isServerError } from "../src/github-app.ts";
import { testIdentityLayer } from "./support/identity.ts";
import {
  BaseRefName,
  ChangedIssue,
  ChangedPullRequest,
  PollCursor,
} from "../src/polling/detection.ts";
import { RepositoryLabelCatalog, RepositoryLabelsNotModified } from "../src/polling/labels.ts";
import { IssuePayload, PullRequestPayload } from "../src/polling/payload.ts";
import { GitHubPolling } from "../src/polling/polling.ts";

const repository = RepositoryName.make("basaltbytes/usine");

const pollingLayer = (client: HttpClient.HttpClient) =>
  GitHubPolling.layer.pipe(
    Layer.provide(testIdentityLayer({ token: "polling-token" })),
    Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
    Layer.provide([NodeServices.layer, NodeCrypto.layer]),
  );

const response = (
  request: HttpClientRequest.HttpClientRequest,
  body: Schema.Json | null,
  options: { readonly status?: number; readonly headers?: HeadersInit } = {},
) =>
  HttpClientResponse.fromWeb(
    request,
    (() => {
      const headers = new Headers(options.headers);
      if (body !== null) headers.set("content-type", "application/json");
      return new Response(body === null ? null : jsonKey(body), {
        status: options.status ?? 200,
        headers,
      });
    })(),
  );

const GraphqlRequest = Schema.Struct({
  query: Schema.String,
  variables: Schema.Struct({ owner: Schema.String, name: Schema.String, number: Schema.Int }),
});

const requestBody = (request: HttpClientRequest.HttpClientRequest) =>
  Effect.gen(function* () {
    assert.strictEqual(request.body._tag, "Uint8Array");
    if (request.body._tag !== "Uint8Array") return assert.fail("missing JSON body");
    return yield* Schema.decodeEffect(Schema.fromJsonString(GraphqlRequest))(
      new TextDecoder().decode(request.body.body),
    );
  });

const issuePayload = (timestamps: {
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly commentCreatedAt: string;
}) => ({
  number: 28,
  title: "Polling triggers",
  body: "Build the trigger path.",
  url: "https://github.com/basaltbytes/usine/issues/28",
  state: "OPEN",
  stateReason: null,
  createdAt: timestamps.createdAt,
  updatedAt: timestamps.updatedAt,
  closedAt: null,
  author: { login: "PhilDL" },
  issueType: null,
  milestone: null,
  timelineItems: { pageInfo: { hasPreviousPage: false, startCursor: null }, nodes: [] },
  labels: { totalCount: 1, nodes: [{ name: "ready" }] },
  assignees: { totalCount: 0, nodes: [] },
  comments: {
    totalCount: 1,
    nodes: [
      {
        author: { login: "PhilDL" },
        body: "Ship it.",
        createdAt: timestamps.commentCreatedAt,
      },
    ],
  },
  closedByPullRequestsReferences: { totalCount: 0, nodes: [] },
});

const pullRequestPayload = {
  number: 51,
  title: "Implement polling",
  body: "Ready for review.",
  url: "https://github.com/basaltbytes/usine/pull/51",
  state: "OPEN",
  isDraft: false,
  merged: false,
  createdAt: "2026-08-30T18:00:00Z",
  updatedAt: "2026-08-30T19:00:00Z",
  mergedAt: null,
  author: { login: "usine-bot" },
  baseRefName: "main",
  baseRefOid: "b".repeat(40),
  headRefName: "feature/issue-28-polling-triggers",
  headRefOid: "abc123",
  additions: 10,
  deletions: 2,
  changedFiles: 3,
  reviewDecision: "REVIEW_REQUIRED",
  mergeable: "MERGEABLE",
  mergeStateStatus: "CLEAN",
  statusCheckRollup: { state: "PENDING" },
  timelineItems: { pageInfo: { hasPreviousPage: false, startCursor: null }, nodes: [] },
  labels: { totalCount: 0, nodes: [] },
  reviewRequests: {
    totalCount: 2,
    // A deleted user or mannequin arrives as a null requestedReviewer.
    nodes: [{ requestedReviewer: { login: "PhilDL" } }, { requestedReviewer: null }],
  },
  reviews: {
    totalCount: 1,
    nodes: [
      {
        author: { login: "reviewer" },
        state: "COMMENTED",
        body: "One note.",
        submittedAt: "2026-08-30T19:05:00Z",
        commit: { oid: "abc123" },
      },
    ],
  },
  reviewThreads: {
    totalCount: 1,
    nodes: [
      {
        isResolved: false,
        isOutdated: false,
        path: "src/index.ts",
        comments: {
          totalCount: 1,
          nodes: [{ author: { login: "reviewer" }, body: "Please fix." }],
        },
      },
    ],
  },
  comments: { totalCount: 0, nodes: [] },
  closingIssuesReferences: { totalCount: 1, nodes: [{ number: 28, state: "OPEN" }] },
};

describe("GitHubPolling", () => {
  for (const status of [200, 304]) {
    it.effect(`separates normal poll cadence from request backoff on HTTP ${status}`, () => {
      let requestCount = 0;
      const client = HttpClient.make((request) =>
        Effect.sync(() => {
          requestCount += 1;
          return response(request, status === 304 ? null : [], {
            status,
            headers:
              requestCount === 1
                ? { "x-poll-interval": "60" }
                : { "x-poll-interval": "60", "retry-after": "90" },
          });
        }),
      );
      return Effect.gen(function* () {
        const polling = yield* GitHubPolling;
        const now = yield* Clock.currentTimeMillis;
        const normal = yield* polling.changes(repository, PollCursor.empty);
        assert.deepStrictEqual(normal.nextPollAt, Option.some(DateTime.makeUnsafe(now + 60_000)));
        assert.deepStrictEqual(normal.backoffUntil, Option.none());
        const limited = yield* polling.changes(repository, PollCursor.empty);
        assert.deepStrictEqual(limited.nextPollAt, Option.some(DateTime.makeUnsafe(now + 90_000)));
        assert.deepStrictEqual(limited.backoffUntil, limited.nextPollAt);
      }).pipe(Effect.provide(pollingLayer(client)));
    });
  }

  it.live(
    "detects issues and PRs with one conditional REST request and an overlapping cursor",
    () => {
      const requests: Array<HttpClientRequest.HttpClientRequest> = [];
      const reset = Math.floor((DateTime.toEpochMillis(DateTime.nowUnsafe()) + 120_000) / 1_000);
      const client = HttpClient.make((request) =>
        Effect.sync(() => {
          requests.push(request);
          return requests.length === 1
            ? response(
                request,
                [
                  { number: 28, updated_at: "2026-08-30T20:00:01Z" },
                  {
                    number: 51,
                    updated_at: "2026-08-30T20:00:02Z",
                    pull_request: { url: "https://api.github.test/pulls/51" },
                  },
                ],
                {
                  headers: {
                    etag: 'W/"state-1"',
                    "x-ratelimit-remaining": "50",
                    "x-ratelimit-reset": String(reset),
                  },
                },
              )
            : response(request, null, { status: 304 });
        }),
      );

      return Effect.gen(function* () {
        const polling = yield* GitHubPolling;
        const first = yield* polling.changes(repository, PollCursor.empty);
        assert.strictEqual(first._tag, "RepositoryChanges");
        if (first._tag !== "RepositoryChanges") return;
        assert(Schema.is(ChangedIssue)(first.items[0]));
        assert(Schema.is(ChangedPullRequest)(first.items[1]));
        assert(Option.isSome(first.cursor.entityTag));
        assert.strictEqual(first.cursor.entityTag.value, 'W/"state-1"');
        assert(Option.isSome(first.cursor.watermark));
        assert.strictEqual(
          DateTime.formatIso(first.cursor.watermark.value),
          "2026-08-30T20:00:02.000Z",
        );
        assert(Option.isSome(first.nextPollAt));
        assert.deepStrictEqual(first.backoffUntil, first.nextPollAt);

        const second = yield* polling.changes(repository, first.cursor);
        assert.strictEqual(second._tag, "RepositoryNotModified");

        assert.strictEqual(requests.length, 2);
        const firstUrl = new URL(requests[0]?.url ?? "");
        assert.strictEqual(firstUrl.searchParams.get("state"), "all");
        assert.strictEqual(firstUrl.searchParams.get("sort"), "updated");
        assert.strictEqual(firstUrl.searchParams.get("direction"), "asc");
        assert.strictEqual(firstUrl.searchParams.get("per_page"), "100");
        assert.strictEqual(firstUrl.searchParams.has("since"), false);
        const secondRequest = requests[1];
        assert(secondRequest !== undefined);
        assert.strictEqual(secondRequest.headers["if-none-match"], 'W/"state-1"');
        assert.strictEqual(
          new URL(secondRequest.url).searchParams.get("since"),
          "2026-08-30T19:59:57Z",
        );
        assert.strictEqual(secondRequest.headers.authorization, "Bearer polling-token");
      }).pipe(Effect.provide(pollingLayer(client)));
    },
  );

  it.effect("keeps polling when GitHub omits the efficiency-only ETag", () => {
    const client = HttpClient.make((request) => Effect.succeed(response(request, [])));

    return Effect.gen(function* () {
      const polling = yield* GitHubPolling;
      // The cursor is only for efficiency; a page without an ETag falls back to unconditional polling and never fails the cycle.
      const detected = yield* polling.changes(repository, PollCursor.empty);
      assert.strictEqual(detected._tag, "RepositoryChanges");
      if (detected._tag !== "RepositoryChanges") return;
      assert(Option.isNone(detected.cursor.entityTag));
    }).pipe(Effect.provide(pollingLayer(client)));
  });

  it.effect("reads a base branch head conditionally and keeps the known head on 304", () => {
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];
    const sha = "a".repeat(40);
    const client = HttpClient.make((request) =>
      Effect.sync(() => {
        requests.push(request);
        if (requests.length === 1) {
          return response(
            request,
            { ref: "refs/heads/release/1.x", object: { sha, type: "commit" } },
            { headers: { etag: 'W/"head-1"' } },
          );
        }
        return requests.length === 2
          ? response(request, null, { status: 304 })
          : response(request, { message: "Not Found" }, { status: 404 });
      }),
    );

    return Effect.gen(function* () {
      const polling = yield* GitHubPolling;
      const baseRefName = BaseRefName.make("release/1.x");
      const first = yield* polling.baseRefHead(repository, baseRefName, Option.none());
      assert.strictEqual(first.sha, sha);
      assert.deepStrictEqual(first.entityTag, Option.some('W/"head-1"'));
      const baseHead = yield* polling.baseRefHead(repository, baseRefName, Option.some(first));
      assert.strictEqual(baseHead, first);
      assert.strictEqual(
        requests[0]?.url,
        "https://api.github.com/repos/basaltbytes/usine/git/ref/heads/release/1.x",
      );
      assert.strictEqual(requests[0]?.headers["if-none-match"], undefined);
      assert.strictEqual(requests[1]?.headers["if-none-match"], 'W/"head-1"');

      // A deleted branch is a 404, which polling answers by fetching its pull requests.
      const missing = yield* Effect.flip(
        polling.baseRefHead(repository, baseRefName, Option.some(first)),
      );
      assert.strictEqual(missing._tag, "GitHubApiError");
      if (missing._tag !== "GitHubApiError") return;
      assert.deepStrictEqual(missing.status, Option.some(404));
    }).pipe(Effect.provide(pollingLayer(client)));
  });

  it.effect("walks paginated change pages within one cycle", () => {
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];
    const client = HttpClient.make((request) =>
      Effect.sync(() => {
        requests.push(request);
        return requests.length === 1
          ? response(request, [{ number: 28, updated_at: "2026-08-30T20:00:01Z" }], {
              headers: {
                etag: 'W/"page-1"',
                link: '<https://api.github.com/repositories/1/issues?page=2>; rel="next"',
              },
            })
          : response(request, [{ number: 29, updated_at: "2026-08-30T20:00:02Z" }]);
      }),
    );

    return Effect.gen(function* () {
      const polling = yield* GitHubPolling;
      const detected = yield* polling.changes(repository, PollCursor.empty);
      assert.strictEqual(detected._tag, "RepositoryChanges");
      if (detected._tag !== "RepositoryChanges") return;
      assert.strictEqual(detected.items.length, 2);
      assert.strictEqual(detected.backlog, false);
      // The first page's ETag stays on the cursor because it matches the canonical URL the next cycle re-requests.
      assert(Option.isSome(detected.cursor.entityTag));
      assert.strictEqual(detected.cursor.entityTag.value, 'W/"page-1"');
      assert(Option.isSome(detected.cursor.watermark));
      assert.strictEqual(
        DateTime.formatIso(detected.cursor.watermark.value),
        "2026-08-30T20:00:02.000Z",
      );
      assert.strictEqual(requests.length, 2);
      assert.strictEqual(requests[1]?.url, "https://api.github.com/repositories/1/issues?page=2");
    }).pipe(Effect.provide(pollingLayer(client)));
  });

  it.effect("walks the complete repository label catalog for Board lane proposals", () => {
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];
    const client = HttpClient.make((request) => {
      requests.push(request);
      return Effect.succeed(
        requests.length === 1
          ? response(request, [{ name: "ready", color: "0E8A16", description: "Ready to start" }], {
              headers: {
                etag: 'W/"labels-1"',
                link: '<https://api.github.com/repositories/1/labels?page=2>; rel="next"',
              },
            })
          : requests.length === 2
            ? response(request, [{ name: "bug", color: "d73a4a", description: null }])
            : response(request, null, { status: 304 }),
      );
    });

    return Effect.gen(function* () {
      const polling = yield* GitHubPolling;
      const catalog = yield* polling.labels(repository, Option.none());
      assert(Schema.is(RepositoryLabelCatalog)(catalog));
      if (!Schema.is(RepositoryLabelCatalog)(catalog)) return;
      assert(Option.isSome(catalog.entityTag));
      if (Option.isNone(catalog.entityTag)) return;
      assert.deepStrictEqual(
        catalog.labels.map(({ name, color, description }) => [
          name,
          color,
          Option.getOrNull(description),
        ]),
        [
          ["bug", "d73a4a", null],
          ["ready", "0E8A16", "Ready to start"],
        ],
      );
      assert.strictEqual(requests.length, 2);
      assert.strictEqual(
        requests[0]?.url,
        "https://api.github.com/repos/basaltbytes/usine/labels?per_page=100",
      );
      assert.strictEqual(requests[1]?.url, "https://api.github.com/repositories/1/labels?page=2");
      const unchanged = yield* polling.labels(repository, catalog.entityTag);
      assert(Schema.is(RepositoryLabelsNotModified)(unchanged));
      assert.strictEqual(requests.length, 3);
      assert.strictEqual(requests[2]?.headers["if-none-match"], catalog.entityTag.value);
    }).pipe(Effect.provide(pollingLayer(client)));
  });

  it.effect("reads all item labels without fetching a snapshot or label history", () => {
    const requests: string[] = [];
    const client = HttpClient.make((request) => {
      requests.push(request.url);
      return Effect.succeed(
        response(
          request,
          [
            {
              name: requests.length === 1 ? "ready" : "review-passed",
              color: "ededed",
              description: null,
            },
          ],
          {
            headers:
              requests.length === 1
                ? {
                    link: '<https://api.github.com/repositories/1/issues/28/labels?page=2>; rel="next"',
                  }
                : {},
          },
        ),
      );
    });
    return Effect.gen(function* () {
      const polling = yield* GitHubPolling;
      const labels = yield* polling.itemLabels(repository, GitHubItemNumber.make(28));
      assert.deepStrictEqual(
        labels.map(({ name }) => name),
        ["ready", "review-passed"],
      );
      assert.deepStrictEqual(requests, [
        "https://api.github.com/repos/basaltbytes/usine/issues/28/labels?per_page=100",
        "https://api.github.com/repositories/1/issues/28/labels?page=2",
      ]);
    }).pipe(Effect.provide(pollingLayer(client)));
  });

  it.effect("completes truncated Item labels before Board lane matching", () => {
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];
    const labels = Array.from({ length: 51 }, (_, index) => `label-${index + 1}`);
    const finalLabel = labels.at(-1) ?? assert.fail("missing label fixture");
    const partialPayload = {
      ...issuePayload({
        createdAt: "2026-08-30T10:00:00Z",
        updatedAt: "2026-08-30T20:00:00Z",
        commentCreatedAt: "2026-08-30T12:00:00Z",
      }),
      labels: { totalCount: labels.length, nodes: labels.slice(0, 50).map((name) => ({ name })) },
      timelineItems: {
        pageInfo: { hasPreviousPage: false, startCursor: null },
        nodes: [
          {
            label: { name: finalLabel },
            actor: { login: "operator", type: "User" },
            createdAt: "2026-08-30T20:00:00Z",
          },
        ],
      },
    };
    const client = HttpClient.make((request) => {
      requests.push(request);
      if (request.url.endsWith("/graphql")) {
        return Effect.succeed(
          response(request, { data: { repository: { issue: partialPayload } } }),
        );
      }
      return Effect.succeed(
        requests.length === 2
          ? response(
              request,
              labels.slice(0, 50).map((name) => ({ name, color: "ededed", description: null })),
              {
                headers: {
                  link: '<https://api.github.com/repositories/1/issues/28/labels?page=2>; rel="next"',
                },
              },
            )
          : response(request, [{ name: finalLabel, color: "ededed", description: null }]),
      );
    });

    return Effect.gen(function* () {
      const polling = yield* GitHubPolling;
      const snapshot = yield* polling.snapshot(
        repository,
        ChangedIssue.make({ number: 28, updatedAt: DateTime.makeUnsafe("2026-08-30T20:00:00Z") }),
      );
      assert.strictEqual(snapshot._tag, "IssueSnapshot");
      if (snapshot._tag !== "IssueSnapshot") return;
      assert.strictEqual(snapshot.payload.labels.totalCount, labels.length);
      assert.strictEqual(snapshot.payload.labelEvents[finalLabel]?.actor?.login, "operator");
      assert.deepStrictEqual(
        snapshot.payload.labels.nodes.map(({ name }) => name),
        [...labels].sort((left, right) => left.localeCompare(right)),
      );
      assert.strictEqual(requests.length, 3);
      assert.strictEqual(
        requests[1]?.url,
        "https://api.github.com/repos/basaltbytes/usine/issues/28/labels?per_page=100",
      );
      assert.strictEqual(
        requests[2]?.url,
        "https://api.github.com/repositories/1/issues/28/labels?page=2",
      );
    }).pipe(Effect.provide(pollingLayer(client)));
  });

  for (const [status, serverError] of [
    [502, true],
    [404, false],
  ] as const) {
    it.effect(
      `classifies a snapshot that fails with HTTP ${status} as ${serverError ? "a" : "no"} server error`,
      () => {
        const client = HttpClient.make((request) =>
          Effect.succeed(response(request, { message: "unavailable" }, { status })),
        );

        return Effect.gen(function* () {
          const polling = yield* GitHubPolling;
          const pending = yield* polling
            .snapshot(
              repository,
              ChangedPullRequest.make({
                number: 12,
                updatedAt: DateTime.makeUnsafe("2026-08-30T20:00:00Z"),
              }),
            )
            .pipe(Effect.flip, Effect.forkChild);
          yield* TestClock.adjust("10 seconds");
          const failure = yield* Fiber.join(pending);
          assert.strictEqual(failure._tag, "GitHubApiError");
          assert.strictEqual(isServerError(failure), serverError);
        }).pipe(Effect.provide(pollingLayer(client)));
      },
    );
  }

  it.effect("does not classify a GraphQL rate limit as a server error", () => {
    const client = HttpClient.make((request) =>
      Effect.succeed(
        response(request, {
          data: null,
          errors: [{ type: "RATE_LIMITED", message: "API rate limit exhausted" }],
        }),
      ),
    );

    return Effect.gen(function* () {
      const polling = yield* GitHubPolling;
      const limited = yield* polling
        .snapshot(
          repository,
          ChangedIssue.make({ number: 28, updatedAt: DateTime.makeUnsafe("2026-08-30T20:00:00Z") }),
        )
        .pipe(Effect.flip);
      assert.strictEqual(limited._tag, "GitHubRateLimitError");
      assert.isFalse(isServerError(limited));
    }).pipe(Effect.provide(pollingLayer(client)));
  });

  it.effect("reports a pull request the repository no longer has as not found", () => {
    const answers = [
      {
        data: { repository: { pullRequest: null } },
        errors: [
          {
            type: "NOT_FOUND",
            message: "Could not resolve to a PullRequest with the number of 51.",
          },
        ],
      },
      { data: { repository: { pullRequest: null } } },
      { data: { repository: null } },
    ];
    const client = HttpClient.make((request) =>
      Effect.sync(() => response(request, answers.shift() ?? null)),
    );

    return Effect.gen(function* () {
      const polling = yield* GitHubPolling;
      const fetch = polling
        .snapshot(
          repository,
          ChangedPullRequest.make({
            number: 51,
            updatedAt: DateTime.makeUnsafe("2026-08-30T19:00:00Z"),
          }),
        )
        .pipe(Effect.flip);

      assert.strictEqual((yield* fetch)._tag, "GitHubItemNotFoundError");

      assert.strictEqual((yield* fetch)._tag, "GitHubItemNotFoundError");
      // A null repository says nothing about the Item.

      assert.strictEqual((yield* fetch)._tag, "InvalidGitHubResponseError");
    }).pipe(Effect.provide(pollingLayer(client)));
  });

  it.effect("finds newer, closed, and missing issues across batches of 50", () => {
    const IssueStatusRequest = Schema.Struct({
      query: Schema.String,
      variables: Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Int])),
    });
    const gone = new Set([7, 55]);
    const closed = new Set([28, 51]);
    const updatedAt = "2026-08-30T21:00:00Z";
    const asked: Array<ReadonlyArray<number>> = [];
    const client = HttpClient.make((request) =>
      Effect.gen(function* () {
        assert.strictEqual(request.body._tag, "Uint8Array");
        if (request.body._tag !== "Uint8Array") return assert.fail("missing JSON body");
        const { query, variables } = yield* Schema.decodeEffect(
          Schema.fromJsonString(IssueStatusRequest),
        )(new TextDecoder().decode(request.body.body));
        const numbers = yield* Effect.forEach(
          Object.entries(variables).filter(([name]) => /^n\d+$/u.test(name)),
          ([, value]) => Schema.decodeUnknownEffect(Schema.Int)(value),
        );
        asked.push(numbers);
        assert.include(
          query,
          `i${numbers.length - 1}: issue(number: $n${numbers.length - 1}) { state updatedAt }`,
        );
        return response(request, {
          data: {
            repository: Object.fromEntries(
              numbers.map((number, index) => [
                `i${index}`,
                gone.has(number)
                  ? null
                  : { state: closed.has(number) ? "CLOSED" : "OPEN", updatedAt },
              ]),
            ),
          },
          errors: numbers
            .filter((number) => gone.has(number))
            .map((number) => ({
              type: "NOT_FOUND",
              message: `Could not resolve to an Issue with the number of ${number}.`,
            })),
        });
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
      const polling = yield* GitHubPolling;
      const numbers = Array.from({ length: 60 }, (_, index) => GitHubItemNumber.make(index + 1));
      const projectedTimes = new Map([
        [8, "2026-08-30T22:00:00Z"],
        [12, "2026-08-30T20:00:00Z"],
        [56, "2026-08-30T20:00:00Z"],
      ]);
      const open = numbers.map((number) => ({
        number,
        updatedAt:
          number === 9
            ? Option.none()
            : Option.some(DateTime.makeUnsafe(projectedTimes.get(number) ?? updatedAt)),
      }));
      const checked = yield* polling.checkOpenIssues(repository, open);
      assert.deepStrictEqual(
        checked.changed,
        [9, 12, 28, 51, 56].map((number) =>
          ChangedIssue.make({ number, updatedAt: DateTime.makeUnsafe(updatedAt) }),
        ),
      );
      assert.deepStrictEqual(checked.missing, [
        GitHubItemNumber.make(7),
        GitHubItemNumber.make(55),
      ]);
      assert.deepStrictEqual(
        asked.map((chunk) => chunk.length),
        [50, 10],
      );
      assert.deepStrictEqual(asked.flat(), numbers);
      const empty = yield* polling.checkOpenIssues(repository, []);
      assert.deepStrictEqual(empty, { missing: [], changed: [] });
      assert.strictEqual(asked.length, 2);
    }).pipe(Effect.provide(pollingLayer(client)));
  });

  it.effect("retries a missing-issue check with both NOT_FOUND and server errors", () => {
    let requests = 0;
    const missing = { type: "NOT_FOUND", message: "Issue 28 no longer exists" };
    const client = HttpClient.make((request) =>
      Effect.sync(() => {
        requests++;
        return response(request, {
          data: {
            repository: {
              i0: null,
              i1: requests === 1 ? null : { state: "CLOSED", updatedAt: "2026-08-30T21:00:00Z" },
            },
          },
          errors:
            requests === 1
              ? [missing, { type: "INTERNAL", message: "Internal server error" }]
              : [missing],
        });
      }),
    );

    return Effect.gen(function* () {
      const polling = yield* GitHubPolling;
      const pending = yield* polling
        .checkOpenIssues(
          repository,
          [28, 29].map((number) => ({
            number: GitHubItemNumber.make(number),
            updatedAt: Option.none(),
          })),
        )
        .pipe(Effect.result, Effect.forkChild);
      yield* TestClock.adjust("10 seconds");
      const result = yield* Fiber.join(pending);
      assert.strictEqual(result._tag, "Success");
      if (result._tag !== "Success") return;
      assert.deepStrictEqual(result.success.missing, [GitHubItemNumber.make(28)]);
      assert.strictEqual(requests, 2);
    }).pipe(Effect.provide(pollingLayer(client)));
  });

  it.effect("does not retry a missing-issue check with NOT_FOUND, INTERNAL, and FORBIDDEN", () => {
    let requests = 0;
    const client = HttpClient.make((request) =>
      Effect.sync(() => {
        requests++;
        return response(request, {
          errors: [
            { type: "NOT_FOUND", message: "Issue 28 no longer exists" },
            { type: "INTERNAL", message: "Internal server error" },
            { type: "FORBIDDEN", message: "Query cannot be completed" },
          ],
        });
      }),
    );

    return Effect.gen(function* () {
      const polling = yield* GitHubPolling;
      const failure = yield* polling
        .checkOpenIssues(
          repository,
          [28, 29].map((number) => ({
            number: GitHubItemNumber.make(number),
            updatedAt: Option.none(),
          })),
        )
        .pipe(Effect.flip);
      assert.strictEqual(failure._tag, "InvalidGitHubResponseError");
      assert.strictEqual(requests, 1);
    }).pipe(Effect.provide(pollingLayer(client)));
  });

  // Catches a hash that changes with the review's URL or the fork flag, which would open a new run
  // for every open pull request when an instance upgrades.
  it.effect("keeps review URLs and the fork flag out of the content hash", () => {
    const url = "https://github.com/basaltbytes/usine/pull/30#pullrequestreview-7";
    let reviews = pullRequestPayload.reviews;
    let origin = {};
    const client = HttpClient.make((request) =>
      Effect.sync(() => {
        const pullRequest = { ...pullRequestPayload, ...origin, reviews };
        return response(request, { data: { repository: { pullRequest } } });
      }),
    );
    return Effect.gen(function* () {
      const polling = yield* GitHubPolling;
      const changed = ChangedPullRequest.make({
        number: 30,
        updatedAt: DateTime.makeUnsafe("2026-08-30T20:00:00Z"),
      });
      const before = yield* polling.snapshot(repository, changed);
      reviews = { ...reviews, nodes: reviews.nodes.map((review) => ({ ...review, url })) };
      origin = { isCrossRepository: true };
      const after = yield* polling.snapshot(repository, changed);
      assert(after._tag === "PullRequestSnapshot");
      assert.isTrue(after.payload.isCrossRepository);
      assert.strictEqual(after.payload.reviews.nodes[0]?.url, url);
      assert.strictEqual(after.contentHash, before.contentHash);
    }).pipe(Effect.provide(pollingLayer(client)));
  });

  it.effect("hashes canonical issue content without any timestamp fields", () => {
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];
    const firstVersion = issuePayload({
      createdAt: "2026-08-30T10:00:00Z",
      updatedAt: "2026-08-30T20:00:00Z",
      commentCreatedAt: "2026-08-30T12:00:00Z",
    });
    const secondVersion = issuePayload({
      createdAt: "2026-08-01T10:00:00Z",
      updatedAt: "2026-08-31T20:00:00Z",
      commentCreatedAt: "2026-08-29T12:00:00Z",
    });
    const contentChange = { ...secondVersion, title: "Polling triggers, revised" };
    const client = HttpClient.make((request) =>
      Effect.sync(() => {
        requests.push(request);
        return response(request, {
          data: {
            repository: {
              issue:
                requests.length === 1
                  ? firstVersion
                  : requests.length === 2
                    ? secondVersion
                    : contentChange,
            },
          },
        });
      }),
    );

    return Effect.gen(function* () {
      const polling = yield* GitHubPolling;
      const changed = ChangedIssue.make({
        number: 28,
        updatedAt: DateTime.makeUnsafe("2026-08-30T20:00:00Z"),
      });
      const first = yield* polling.snapshot(repository, changed);
      const second = yield* polling.snapshot(repository, changed);
      const changedContent = yield* polling.snapshot(repository, changed);
      assert.strictEqual(first._tag, "IssueSnapshot");
      assert.strictEqual(second._tag, "IssueSnapshot");
      assert.strictEqual(first.contentHash, second.contentHash);
      assert.notStrictEqual(first.contentHash, changedContent.contentHash);

      const body = yield* requestBody(requests[0] ?? assert.fail("missing GraphQL request"));
      assert.strictEqual(body.variables.owner, "basaltbytes");
      assert.strictEqual(body.variables.name, "usine");
      assert.strictEqual(body.variables.number, 28);
      assert.match(String(body.query), /comments\(last: 20\)/u);
      assert.match(String(body.query), /includeClosedPrs: true/u);
    }).pipe(Effect.provide(pollingLayer(client)));
  });

  it.effect("changes the content hash when a label is added and restores it when removed", () => {
    const timestamps = {
      createdAt: "2026-08-30T10:00:00Z",
      updatedAt: "2026-08-30T20:00:00Z",
      commentCreatedAt: "2026-08-30T12:00:00Z",
    };
    const ready = issuePayload(timestamps);
    const excluded = {
      ...ready,
      labels: { totalCount: 2, nodes: [{ name: "ready" }, { name: "review-passed" }] },
    };
    const versions = [ready, excluded, ready];
    let requests = 0;
    const client = HttpClient.make((request) =>
      Effect.sync(() => {
        const issue = versions[requests] ?? assert.fail("unexpected snapshot request");
        requests += 1;
        return response(request, { data: { repository: { issue } } });
      }),
    );

    return Effect.gen(function* () {
      const polling = yield* GitHubPolling;
      const changed = ChangedIssue.make({
        number: 28,
        updatedAt: DateTime.makeUnsafe("2026-08-30T20:00:00Z"),
      });
      const before = yield* polling.snapshot(repository, changed);
      const added = yield* polling.snapshot(repository, changed);
      const removed = yield* polling.snapshot(repository, changed);
      assert.notStrictEqual(before.contentHash, added.contentHash);
      assert.strictEqual(before.contentHash, removed.contentHash);
    }).pipe(Effect.provide(pollingLayer(client)));
  });

  it.effect("fetches the complete pull-request slice selected by a changed PR", () => {
    let captured: HttpClientRequest.HttpClientRequest | undefined;
    const client = HttpClient.make((request) => {
      captured = request;
      return Effect.succeed(
        response(request, { data: { repository: { pullRequest: pullRequestPayload } } }),
      );
    });

    return Effect.gen(function* () {
      const polling = yield* GitHubPolling;
      const snapshot = yield* polling.snapshot(
        repository,
        ChangedPullRequest.make({
          number: 51,
          updatedAt: DateTime.makeUnsafe("2026-08-30T19:00:00Z"),
        }),
      );
      assert.strictEqual(snapshot._tag, "PullRequestSnapshot");
      if (snapshot._tag !== "PullRequestSnapshot") return;
      assert.strictEqual(snapshot.payload.reviewThreads.nodes[0]?.path, "src/index.ts");
      assert.strictEqual(snapshot.payload.headRefOid, "abc123");

      assert(captured !== undefined);
      const body = yield* requestBody(captured);
      assert.match(String(body.query), /reviewThreads\(first: 50\)/u);
      // The fields of a review, whose own objects have one level, include its URL.
      const reviewUrl = /reviews\(last: 20\) \{\s*totalCount\s*nodes \{([^{}]|\{[^{}]*\})*\burl\b/u;
      assert.match(String(body.query), reviewUrl);
      assert.match(String(body.query), /statusCheckRollup \{ state \}/u);
      assert.match(String(body.query), /\bisCrossRepository\b/u);
    }).pipe(Effect.provide(pollingLayer(client)));
  });

  it.effect("normalizes GitHub's nullable connections to empty connections", () => {
    const base = {
      ...pullRequestPayload,
      reviewThreads: { totalCount: 0, nodes: [] },
      comments: { totalCount: 0, nodes: [] },
    };
    const nullConnections = {
      ...base,
      labels: null,
      reviewRequests: null,
      reviews: null,
      closingIssuesReferences: null,
    };
    const emptyConnections = {
      ...base,
      labels: { totalCount: 0, nodes: [] },
      reviewRequests: { totalCount: 0, nodes: [] },
      reviews: { totalCount: 0, nodes: [] },
      closingIssuesReferences: { totalCount: 0, nodes: [] },
    };
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];
    const client = HttpClient.make((request) =>
      Effect.sync(() => {
        requests.push(request);
        return response(request, {
          data: {
            repository: {
              pullRequest: requests.length === 1 ? nullConnections : emptyConnections,
            },
          },
        });
      }),
    );

    return Effect.gen(function* () {
      const polling = yield* GitHubPolling;
      const changed = ChangedPullRequest.make({
        number: 51,
        updatedAt: DateTime.makeUnsafe("2026-08-30T19:00:00Z"),
      });
      const fromNulls = yield* polling.snapshot(repository, changed);
      const fromEmpties = yield* polling.snapshot(repository, changed);
      assert.strictEqual(fromNulls._tag, "PullRequestSnapshot");
      if (fromNulls._tag !== "PullRequestSnapshot") return;
      // A null connection is equivalent to an empty one; the payload stays non-null and both hash to the same Event identity.
      assert.deepStrictEqual(fromNulls.payload.labels, { totalCount: 0, nodes: [] });
      assert.deepStrictEqual(fromNulls.payload.reviews, { totalCount: 0, nodes: [] });
      assert.strictEqual(fromNulls.contentHash, fromEmpties.contentHash);
    }).pipe(Effect.provide(pollingLayer(client)));
  });

  it.effect(
    "keeps only the latest event of each current label in both streams and hashes actors, not times",
    () => {
      const labeled = (
        name: string,
        actor: { login: string; type: string } | null,
        createdAt: string,
      ) => ({ label: { name }, actor, createdAt });
      const bot = { login: "usine", type: "Bot" };
      const human = { login: "operator", type: "User" };
      const oldTime = "2026-08-30T10:00:00Z";
      const newTime = "2026-08-30T11:00:00Z";
      const base = issuePayload({
        createdAt: oldTime,
        updatedAt: newTime,
        commentCreatedAt: oldTime,
      });
      let actor = bot;
      let time = oldTime;
      const client = HttpClient.make((request) =>
        Effect.gen(function* () {
          const field = (yield* requestBody(request)).query.includes("UsineIssuePayload")
            ? "issue"
            : "pullRequest";
          return yield* Effect.succeed(
            response(request, {
              data: {
                repository: {
                  [field]: {
                    ...(field === "issue" ? base : pullRequestPayload),
                    labels: {
                      totalCount: 4,
                      nodes: ["ready", "createdAt", "__proto__", "unknown"].map((name) => ({
                        name,
                      })),
                    },
                    timelineItems: {
                      pageInfo: { hasPreviousPage: false, startCursor: null },
                      nodes: [
                        labeled("ready", human, oldTime),
                        null,
                        labeled("removed", human, newTime),
                        labeled("ready", bot, time),
                        labeled("createdAt", actor, time),
                        labeled("__proto__", null, time),
                      ],
                    },
                  },
                },
              },
            }),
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
        const polling = yield* GitHubPolling;
        const decodedValue4 = yield* Schema.decodeEffect(IssuePayload)(base);
        assert.deepStrictEqual(decodedValue4.labelEvents, {});
        const decodedValue5 = yield* Schema.decodeEffect(PullRequestPayload)(pullRequestPayload);
        assert.deepStrictEqual(decodedValue5.labelEvents, {});
        for (const item of [
          ChangedIssue.make({ number: 28, updatedAt: DateTime.makeUnsafe(newTime) }),
          ChangedPullRequest.make({ number: 51, updatedAt: DateTime.makeUnsafe(newTime) }),
        ]) {
          actor = bot;
          time = oldTime;
          const first = yield* polling.snapshot(repository, item);
          assert.deepStrictEqual(
            first.payload.labelEvents,
            Object.fromEntries([
              ["ready", { actor: bot, createdAt: oldTime }],
              ["createdAt", { actor: bot, createdAt: oldTime }],
              ["__proto__", { actor: null, createdAt: oldTime }],
            ]),
          );
          time = newTime;
          const later = yield* polling.snapshot(repository, item);
          assert.strictEqual(first.contentHash, later.contentHash);
          actor = human;
          const reassigned = yield* polling.snapshot(repository, item);
          assert.notStrictEqual(later.contentHash, reassigned.contentHash);
        }
      }).pipe(Effect.provide(pollingLayer(client)));
    },
  );

  it.effect(
    "walks older label pages until current labels are found without overwriting newer actors",
    () => {
      const requests: Array<HttpClientRequest.HttpClientRequest> = [];
      const createdAt = "2026-08-30T10:00:00Z";
      const recent = {
        label: { name: "ready" },
        actor: { login: "usine", type: "Bot" },
        createdAt,
      };
      const older = {
        label: { name: "old" },
        actor: { login: "operator", type: "User" },
        createdAt,
      };
      const client = HttpClient.make((request) => {
        requests.push(request);
        return Effect.succeed(
          response(request, {
            data: {
              repository:
                requests.length === 1
                  ? {
                      issue: {
                        ...issuePayload({
                          createdAt,
                          updatedAt: createdAt,
                          commentCreatedAt: createdAt,
                        }),
                        labels: { totalCount: 2, nodes: [{ name: "ready" }, { name: "old" }] },
                        timelineItems: {
                          pageInfo: { hasPreviousPage: true, startCursor: "page-1" },
                          nodes: [recent],
                        },
                      },
                    }
                  : {
                      issueOrPullRequest: {
                        timelineItems: {
                          pageInfo: { hasPreviousPage: true, startCursor: "page-2" },
                          nodes: [older, { ...recent, actor: older.actor }],
                        },
                      },
                    },
            },
          }),
        );
      });
      return Effect.gen(function* () {
        const polling = yield* GitHubPolling;
        const result = yield* polling.snapshot(
          repository,
          ChangedIssue.make({ number: 28, updatedAt: DateTime.makeUnsafe(createdAt) }),
        );
        assert.deepStrictEqual(result.payload.labelEvents, {
          ready: { actor: recent.actor, createdAt },
          old: { actor: older.actor, createdAt },
        });
        assert.strictEqual(requests.length, 2);
        const first = yield* requestBody(requests[0] ?? assert.fail("missing initial query"));
        assert.include(first.query, "itemTypes: [LABELED_EVENT]");
        const second = requests[1] ?? assert.fail("missing continuation query");
        if (second.body._tag !== "Uint8Array") return assert.fail("missing request body");
        assert.include(new TextDecoder().decode(second.body.body), '"before":"page-1"');
      }).pipe(Effect.provide(pollingLayer(client)));
    },
  );

  for (const startCursor of [null, "cursor"]) {
    it.effect(
      startCursor === null
        ? "rejects label history with a missing pagination cursor"
        : "preserves the snapshot and partial label provenance at the ten-page limit",
      () => {
        let requests = 0;
        const createdAt = "2026-08-30T10:00:00Z";
        const event = { actor: { login: "PhilDL", type: "User" }, createdAt };
        const labels = {
          totalCount: 3,
          nodes: ["ready", "old", "unknown"].map((name) => ({ name })),
        };
        const payload = issuePayload({
          createdAt,
          updatedAt: createdAt,
          commentCreatedAt: createdAt,
        });
        const client = HttpClient.make((request) => {
          requests += 1;
          const timelineItems = {
            pageInfo: { hasPreviousPage: true, startCursor },
            nodes:
              requests === 1 || requests === 10
                ? [{ ...event, label: { name: requests === 1 ? "ready" : "old" } }]
                : [],
          };
          return Effect.succeed(
            response(request, {
              data: {
                repository:
                  requests === 1
                    ? { issue: { ...payload, labels, timelineItems } }
                    : { issueOrPullRequest: { timelineItems } },
              },
            }),
          );
        });
        return Effect.gen(function* () {
          const polling = yield* GitHubPolling;
          const snapshot = polling.snapshot(
            repository,
            ChangedIssue.make({ number: 28, updatedAt: DateTime.makeUnsafe(createdAt) }),
          );
          if (startCursor === null) {
            const failure = yield* Effect.flip(snapshot);
            assert.strictEqual(failure._tag, "InvalidGitHubResponseError");
            assert.strictEqual(requests, 1);
          } else {
            const result = yield* snapshot;
            assert.deepStrictEqual(result.payload.labels, labels);
            assert.deepStrictEqual(result.payload.labelEvents, { ready: event, old: event });
            assert.strictEqual(requests, 10);
          }
        }).pipe(Effect.provide(pollingLayer(client)));
      },
    );
  }

  it.live("turns GitHub retry guidance into a typed rate-limit deadline", () => {
    const client = HttpClient.make((request) =>
      Effect.succeed(
        response(
          request,
          { message: "slow down" },
          { status: 429, headers: { "retry-after": "60" } },
        ),
      ),
    );

    return Effect.gen(function* () {
      const polling = yield* GitHubPolling;
      const before = yield* Clock.currentTimeMillis;
      const failure = yield* polling.changes(repository, PollCursor.empty).pipe(Effect.flip);
      assert.strictEqual(failure._tag, "GitHubRateLimitError");
      if (failure._tag === "GitHubRateLimitError") {
        assert(DateTime.toEpochMillis(failure.retryAt) >= before + 59_000);
      }
    }).pipe(Effect.provide(pollingLayer(client)));
  });
});
