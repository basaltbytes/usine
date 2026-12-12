import { assert, describe, it } from "@effect/vitest";
import { LoadedInstance } from "@usine/config/instance";
import { UsineConfig } from "@usine/config/factory";
import { RepositoryName } from "@usine/core/repository";
import { GitHubApiError } from "@usine/github/github-app";
import {
  ChangedIssue,
  ContentHash,
  GitHubPolling,
  IssueSnapshot,
  PollCursor,
  RepositoryChanges,
  RepositoryLabelCatalog,
  RepositoryNotModified,
} from "@usine/github/polling";
import { DateTime, Deferred, Effect, Fiber, Option, Schema } from "effect";
import { TestClock } from "effect/testing";
import { TestPolling } from "./support/polling.ts";
import { fixedInstance } from "./support/current-instance.ts";
import { pollingTestLayer, unmovedBaseRefHead } from "./support/polling.ts";

const repository = RepositoryName.make("basaltbytes/usine");
const instance = Effect.gen(function* () {
  const decodedValue1 = yield* Schema.decodeEffect(UsineConfig)({
    version: 1,
    repos: [{ name: repository }],
    settings: { ci_poll_interval: 60 },
  });
  return LoadedInstance.make({
    config: decodedValue1,
    agents: [],
    loops: [],
    invalidAgents: [],
    quarantinedLoops: [],
    warnings: [],
  });
});
const changed = ChangedIssue.make({
  number: 74,
  updatedAt: DateTime.makeUnsafe("2026-09-06T12:00:00Z"),
});
const snapshot = IssueSnapshot.make({
  contentHash: ContentHash.make("a".repeat(64)),
  payload: {
    number: 74,
    title: "Online backup",
    body: "",
    url: "https://github.com/basaltbytes/usine/issues/74",
    state: "OPEN",
    stateReason: null,
    createdAt: "2026-09-06T10:00:00Z",
    updatedAt: "2026-09-06T12:00:00Z",
    closedAt: null,
    author: null,
    issueType: null,
    milestone: null,
    labelEvents: {},
    labels: { totalCount: 0, nodes: [] },
    assignees: { totalCount: 0, nodes: [] },
    comments: { totalCount: 0, nodes: [] },
    closedByPullRequestsReferences: { totalCount: 0, nodes: [] },
  },
});
const labels = () =>
  Effect.succeed(RepositoryLabelCatalog.make({ entityTag: Option.none(), labels: [] }));

describe("Polling self-write Hints", () => {
  it.effect("coalesces repository hints without moving the 60-second backstop", () => {
    let requests = 0;
    const github: GitHubPolling["Service"] = {
      itemLabels: () => Effect.die("unused item labels"),
      baseRefHead: unmovedBaseRefHead,
      checkOpenIssues: () => Effect.succeed({ missing: [], closed: [] }),
      missingIssues: () => Effect.succeed([]),
      labels,
      changes: (_repository, cursor) =>
        Effect.sync(() => {
          requests += 1;
          return RepositoryNotModified.make({ cursor, nextPollAt: Option.none() });
        }),
      snapshot: () => Effect.die("no item changed"),
    };
    return Effect.gen(function* () {
      const fixtureInstance = yield* instance;
      const polling = yield* TestPolling;
      for (let index = 0; index < 20; index += 1) yield* polling.hint(repository);
      yield* polling.hint(RepositoryName.make("unknown/repository"));

      const fiber = yield* polling.run(fixedInstance(fixtureInstance)).pipe(Effect.forkChild);
      yield* TestClock.adjust("1 millis");
      assert.strictEqual(requests, 2, "one full poll and one coalesced repository refresh");
      yield* TestClock.adjust("59998 millis");
      assert.strictEqual(requests, 2);
      yield* TestClock.adjust("1 millis");
      assert.strictEqual(requests, 3, "the backstop still starts at 60 seconds");
      yield* Fiber.interrupt(fiber);
    }).pipe(Effect.provide(pollingTestLayer(github)));
  });

  it.effect("extends an in-flight wait when another writer reports a later retry deadline", () => {
    let snapshots = 0;
    const github: GitHubPolling["Service"] = {
      itemLabels: () => Effect.die("unused item labels"),
      baseRefHead: unmovedBaseRefHead,
      checkOpenIssues: () => Effect.succeed({ missing: [], closed: [] }),
      missingIssues: () => Effect.succeed([]),
      labels,
      changes: (_repository, cursor) =>
        Effect.succeed(RepositoryNotModified.make({ cursor, nextPollAt: Option.none() })),
      snapshot: () =>
        Effect.sync(() => {
          snapshots += 1;
          return snapshot;
        }),
    };
    return Effect.gen(function* () {
      const fixtureInstance = yield* instance;
      const polling = yield* TestPolling;

      const fiber = yield* polling.run(fixedInstance(fixtureInstance)).pipe(Effect.forkChild);
      yield* TestClock.adjust("1 millis");
      yield* polling.hint(repository, changed, Option.some(DateTime.makeUnsafe(90_000)));
      yield* TestClock.adjust("40 seconds");
      yield* polling.hint(repository, changed, Option.some(DateTime.makeUnsafe(180_000)));
      yield* TestClock.adjust("49999 millis");
      assert.strictEqual(
        snapshots,
        0,
        "the old deadline cannot release a wait extended by another writer",
      );
      yield* TestClock.adjust("90 seconds");
      assert(snapshots > 0);
      yield* Fiber.interrupt(fiber);
    }).pipe(Effect.provide(pollingTestLayer(github)));
  });

  it.effect("honors true request backoff from a response before fetching a Hint", () => {
    let requests = 0;
    let snapshots = 0;
    const until = DateTime.makeUnsafe(90_000);
    const github: GitHubPolling["Service"] = {
      itemLabels: () => Effect.die("unused item labels"),
      baseRefHead: unmovedBaseRefHead,
      checkOpenIssues: () => Effect.succeed({ missing: [], closed: [] }),
      missingIssues: () => Effect.succeed([]),
      labels,
      changes: (_repository, cursor) =>
        Effect.suspend(() => {
          requests += 1;
          return Effect.succeed(
            RepositoryNotModified.make({
              cursor,
              nextPollAt: Option.some(until),
              backoffUntil: Option.some(until),
            }),
          );
        }),
      snapshot: () =>
        Effect.sync(() => {
          snapshots += 1;
          return snapshot;
        }),
    };
    return Effect.gen(function* () {
      const fixtureInstance = yield* instance;
      const polling = yield* TestPolling;

      const fiber = yield* polling.run(fixedInstance(fixtureInstance)).pipe(Effect.forkChild);
      yield* TestClock.adjust("1 millis");
      yield* polling.hint(repository, changed);
      yield* TestClock.adjust("89998 millis");
      assert.strictEqual(snapshots, 0);
      assert.strictEqual(requests, 1);
      yield* TestClock.adjust("1 millis");
      assert.strictEqual(snapshots, 1);
      yield* Fiber.interrupt(fiber);
    }).pipe(Effect.provide(pollingTestLayer(github)));
  });

  it.effect(
    "serializes a slow Hint with explicit polls and lets the backstop repair a failed snapshot",
    () =>
      Effect.gen(function* () {
        const fixtureInstance = yield* instance;
        const snapshotStarted = yield* Deferred.make<void>();
        const releaseSnapshot = yield* Deferred.make<void>();
        let requests = 0;
        let snapshots = 0;
        const github: GitHubPolling["Service"] = {
          itemLabels: () => Effect.die("unused item labels"),
          baseRefHead: unmovedBaseRefHead,
          checkOpenIssues: () => Effect.succeed({ missing: [], closed: [] }),
          missingIssues: () => Effect.succeed([]),
          labels,
          changes: (_repository, cursor) =>
            Effect.sync(() => {
              requests += 1;
              return requests === 1
                ? RepositoryNotModified.make({ cursor, nextPollAt: Option.none() })
                : RepositoryChanges.make({
                    cursor: PollCursor.empty,
                    items: [changed],
                    backlog: false,
                    nextPollAt: Option.none(),
                  });
            }),
          snapshot: () =>
            Effect.gen(function* () {
              snapshots += 1;
              if (snapshots === 1) {
                yield* Deferred.succeed(snapshotStarted, undefined);
                yield* Deferred.await(releaseSnapshot);
                return yield* GitHubApiError.make({
                  operation: "fetch-issue-snapshot",
                  status: Option.some(503),
                  message: "Temporary snapshot failure",
                });
              }
              return snapshot;
            }),
        };
        yield* Effect.gen(function* () {
          const polling = yield* TestPolling;

          const background = yield* polling
            .run(fixedInstance(fixtureInstance))
            .pipe(Effect.forkChild);
          yield* TestClock.adjust("1 millis");
          yield* polling.hint(repository, changed);
          yield* Deferred.await(snapshotStarted);

          const explicit = yield* polling.poll(fixtureInstance).pipe(Effect.forkChild);
          yield* TestClock.adjust("1 millis");
          assert.strictEqual(requests, 1, "the conditional poll waits for the in-flight Hint");
          yield* Deferred.succeed(releaseSnapshot, undefined);
          const recovered = yield* Fiber.join(explicit);
          assert.strictEqual(recovered.changedItems, 1);
          assert.deepStrictEqual(recovered.failures, []);
          assert.strictEqual(snapshots, 2);
          yield* Fiber.interrupt(background);
        }).pipe(Effect.provide(pollingTestLayer(github)));
      }),
  );
});
