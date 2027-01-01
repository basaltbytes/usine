// @module-tag timing
import { StreamName, PluginName } from "@usine/core/plugin";
import { gitHubHostOverStore } from "./support/polling.ts";
import { LoopEffects } from "@usine/engine/effects";
import { catalog } from "@usine/agents/harness";
import { idleCiMonitor } from "./support/ci.ts";
import { sqliteTempDirectory } from "../../../tooling/test/sqlite.mts";
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { AgentFile } from "@usine/config/agent";
import { UsineConfig } from "@usine/config/factory";
import { LoadedInstance } from "@usine/config/instance";
import { LoopFile, PromptTemplate } from "@usine/config/loop";
import { ConfigParser } from "@usine/config/parser";
import { Trigger } from "@usine/config/stream";
import { AgentName, AgentPersona } from "@usine/core/agent";
import { Effort, Harness, ModelId } from "@usine/core/agent/brain";
import { InstanceDirectory } from "@usine/core/instance";
import { LoopName } from "@usine/core/loop";
import { RepositoryName } from "@usine/core/repository";
import type { RunId } from "@usine/core/run";
import { StepName } from "@usine/core/step";
import { WorkerName } from "@usine/core/worker";
import { RunEngine } from "@usine/engine/engine";
import { ItemProjectionReader } from "@usine/engine/item-projection";
import { GitHubItemNumber, gitHubItemKey } from "@usine/github/item";
import { layer as localEngineLayer } from "@usine/engine/local-sqlite";
import { StepExecutor } from "@usine/engine/step-executor";
import { Source } from "@usine/expression/expression-engine";
import { GitHubApiError, GitHubRateLimitError } from "@usine/github/github-app";
import {
  ChangedIssue,
  ContentHash,
  EntityTag,
  GitHubItemNotFoundError,
  GitHubPolling,
  IssueSnapshot,
  PollCursor,
  RepositoryChanges,
  RepositoryLabelCatalog,
  RepositoryLabelsNotModified,
  RepositoryNotModified,
} from "@usine/github/polling";
import { DateTime, Effect, FileSystem, Layer, Option, Schema } from "effect";
import { TestClock } from "effect/testing";
import { projectBoard } from "../src/board/projection.ts";
import { TestPolling, testPollingLayer } from "./support/polling.ts";
import {
  alwaysHoldsLayer,
  inertGitHubLabelWriterLayer,
  pollingTestLayer,
  memoryCursorStore,
  unmovedBaseRefHead,
} from "./support/polling.ts";
import { catalogPools } from "./support/pools.ts";
import { appIdentityKind } from "./support/github-app.ts";
import { celWithStreams } from "./support/streams.ts";
import { issueStream } from "./support/streams.ts";
import { intakeLayer } from "./support/intake.ts";

const repository = RepositoryName.make("basaltbytes/usine");
const config = Schema.decodeEffect(UsineConfig)({
  version: 1,
  repos: [
    {
      name: repository,
      lanes: [
        { name: "Open", sources: [{ state: "issue-open" }] },
        { name: "Closed", sources: [{ state: "issue-closed" }] },
      ],
    },
  ],
});
const agent = AgentFile.make({
  name: AgentName.make("developer"),
  harness: Harness.make("codex"),
  model: ModelId.make("gpt-5.6-sol"),
  options: { effort: Effort.make("high") },
  persona: AgentPersona.make("Implement the issue."),
});
const loop = LoopFile.make({
  name: LoopName.make("start-dev"),
  trigger: Trigger.make({ on: issueStream.name, if: Source.make('item.state == "OPEN"') }),
  selector: Option.none(),
  approval: "required",
  step: StepName.make("run"),
  agent: agent.name,
  body: PromptTemplate.make("Implement issue {{ item.number }}."),
});
const instanceWith = (loops: ReadonlyArray<LoopFile>) =>
  Effect.gen(function* () {
    return LoadedInstance.make({
      config: yield* config,
      agents: [agent],
      invalidAgents: [],
      loops,
      quarantinedLoops: [],
      warnings: [],
    });
  });
const emptyCatalog = RepositoryLabelCatalog.make({ entityTag: Option.none(), labels: [] });
const issue28 = IssueSnapshot.make({
  contentHash: ContentHash.make("a".repeat(64)),
  payload: {
    number: 28,
    title: "Polling triggers",
    body: "Build the trigger path.",
    url: "https://github.com/basaltbytes/usine/issues/28",
    state: "OPEN",
    stateReason: null,
    createdAt: "2026-08-30T10:00:00Z",
    updatedAt: "2026-08-30T20:00:00Z",
    closedAt: null,
    author: { login: "PhilDL" },
    issueType: null,
    milestone: null,
    labelEvents: {},
    labels: { totalCount: 0, nodes: [] },
    assignees: { totalCount: 0, nodes: [] },
    comments: { totalCount: 0, nodes: [] },
    closedByPullRequestsReferences: { totalCount: 0, nodes: [] },
  },
});

const closedAt = "2026-08-30T21:00:00Z";
const closed = IssueSnapshot.make({
  contentHash: ContentHash.make("b".repeat(64)),
  payload: {
    ...issue28.payload,
    state: "CLOSED",
    stateReason: "COMPLETED",
    updatedAt: closedAt,
    closedAt,
    closedByPullRequestsReferences: {
      totalCount: 1,
      nodes: [
        {
          number: 29,
          state: "MERGED",
          isDraft: false,
          url: "https://github.com/basaltbytes/usine/pull/29",
        },
      ],
    },
  },
});

const projectedOpenIssue: ItemProjectionReader["Service"] = {
  get: () => Effect.succeedNone,
  list: () => Effect.die("the poll does not list projections"),
  target: (id) => Effect.succeed({ kind: "item", id }),
  unsettled: () =>
    Effect.succeed([{ itemKey: gitHubItemKey(repository, 28), payload: issue28.payload }]),
};

const gatedExecutor = Layer.succeed(StepExecutor)({
  workers: Effect.succeed([WorkerName.make("local")]),
  isLive: () => Effect.succeed(false),
  outcome: () => Effect.succeedNone,
  recover: () => Effect.succeed("found" as const),
  intervene: () => Effect.void,
  interrupt: () => Effect.void,
  occupy: (worker) => Effect.succeed({ worker, kind: "local", release: Effect.void }),
  sweep: Effect.void,
  discard: () => Effect.void,
  reserve: () => Effect.die("an approval-gated test run must not reserve a worker"),
  execute: () => Effect.die("an approval-gated test run must not start an Attempt"),
});

/** One `usine up` process over the instance database in `directory`. */
const processLayer = (directory: InstanceDirectory, github: GitHubPolling["Service"]) => {
  const dependencies = Layer.mergeAll(
    appIdentityKind,
    localEngineLayer(directory).pipe(
      Layer.provide(catalogPools),
      Layer.provide(gatedExecutor),
      Layer.provide(alwaysHoldsLayer),
      Layer.provide(LoopEffects.none),
    ),
    celWithStreams,
    ConfigParser.layer.pipe(Layer.provide(celWithStreams)),
    inertGitHubLabelWriterLayer,
    Layer.succeed(GitHubPolling, github),
  );
  return Layer.merge(
    dependencies,
    testPollingLayer().pipe(
      Layer.provide(gitHubHostOverStore),
      Layer.provide(intakeLayer),
      Layer.provide(idleCiMonitor),
      Layer.provide(dependencies),
    ),
  );
};

const waitForState = Effect.fn("test.waitForState")(function* (
  runId: RunId,
  tag: "Canceled" | "Waiting",
) {
  const engine = yield* RunEngine;
  for (let poll = 0; poll < 500; poll += 1) {
    const snapshot = yield* engine.inspect(runId);
    if (snapshot.run.state._tag === tag) return snapshot;
    yield* Effect.sleep("10 millis");
  }
  return yield* Effect.die(`Run ${runId} did not reach ${tag}`);
});

const notFound = GitHubItemNotFoundError.make({
  operation: "fetch-issue-snapshot",
  item: 28,
  message: "GitHub has no issue 28",
});
const originalTime = DateTime.makeUnsafe(issue28.payload.updatedAt);
const changedIssue = ChangedIssue.make({ number: 28, updatedAt: DateTime.makeUnsafe(closedAt) });

const startWithOpenIssue = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const currentDirectory = yield* fileSystem.makeTempDirectoryScoped({
    directory: sqliteTempDirectory(),
    prefix: "usine-open-issues-",
  });
  const directory = InstanceDirectory.make(currentDirectory);
  const instance = yield* instanceWith([loop]);
  const github: GitHubPolling["Service"] = {
    labels: () => Effect.succeed(emptyCatalog),
    changes: (_, cursor) =>
      Effect.succeed(
        Option.isNone(cursor.entityTag)
          ? RepositoryChanges.make({
              cursor: PollCursor.make({
                entityTag: Option.some(EntityTag.make('W/"unchanged"')),
                watermark: Option.some(originalTime),
              }),
              items: [ChangedIssue.make({ number: 28, updatedAt: originalTime })],
              backlog: false,
              nextPollAt: Option.none(),
            })
          : RepositoryNotModified.make({ cursor, nextPollAt: Option.none() }),
      ),
    snapshot: () => Effect.succeed(issue28),
    itemLabels: () => Effect.die("unused item labels"),
    baseRefHead: unmovedBaseRefHead,
    checkOpenIssues: () => Effect.succeed({ missing: [], changed: [] }),
  };
  const runId = yield* Effect.gen(function* () {
    const polling = yield* TestPolling;
    const cycle = yield* polling.poll(instance);
    const submission = cycle.submissions[0];
    assert(submission?._tag === "Claimed");
    yield* waitForState(submission.runId, "Waiting");
    return submission.runId;
  }).pipe(Effect.provide(processLayer(directory, github)));
  return { directory, github, instance, runId };
});

describe("TestPolling open-issue check", () => {
  it.live.each(["deleted", "closed by a merge", "missing when fetching a missed close"] as const)(
    "moves an issue %s out of the open lanes on restart despite a 304",
    (outcome) =>
      Effect.gen(function* () {
        const fixtureConfig = yield* config;
        const { directory, github, instance, runId } = yield* startWithOpenIssue;
        const restarted: GitHubPolling["Service"] = {
          ...github,
          snapshot: () =>
            outcome === "closed by a merge" ? Effect.succeed(closed) : Effect.fail(notFound),
          checkOpenIssues: (_, open) =>
            Effect.succeed(
              outcome === "deleted"
                ? { missing: open.map(({ number }) => number), changed: [] }
                : { missing: [], changed: [changedIssue] },
            ),
        };
        yield* Effect.gen(function* () {
          const polling = yield* TestPolling;
          const items = yield* ItemProjectionReader;
          const cycle = yield* polling.poll(instance);
          assert.deepStrictEqual(cycle.failures, []);
          assert.strictEqual(cycle.changedItems, 0);
          const stored = yield* items.list(repository, { limit: 10 });
          const projection = stored[0];
          assert(projection !== undefined);
          if (outcome !== "closed by a merge") {
            assert(Option.isSome(projection.goneAt));
          } else {
            assert(Option.isNone(projection.goneAt));
            assert.deepStrictEqual(projection.payload, closed.payload);
            assert.deepStrictEqual(
              projection.settledAt,
              Option.some(DateTime.makeUnsafe(closedAt)),
            );
          }
          const revoked = yield* waitForState(runId, "Canceled");
          assert(revoked.run.state._tag === "Canceled");
          assert.strictEqual(revoked.run.state.reason._tag, "Revoked");

          const managed = fixtureConfig.repos[0];
          assert(managed !== undefined);
          const board = yield* projectBoard(managed, [], stored, [], catalog.pools);
          assert.deepStrictEqual(board.lanes[0]?.items, []);
          assert.strictEqual(board.lanes[1]?.items[0]?.state, "issue-closed");
          const currentOpenIssues = yield* items.unsettled(
            PluginName.make("github"),
            StreamName.make("github.issue"),
            Option.some(repository),
          );
          assert.deepStrictEqual(currentOpenIssues, []);
        }).pipe(Effect.provide(processLayer(directory, restarted)));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "fails the poll without marking a REST-detected issue gone when its snapshot is missing",
    () =>
      Effect.gen(function* () {
        const { directory, github, instance, runId } = yield* startWithOpenIssue;
        const detected: GitHubPolling["Service"] = {
          ...github,
          changes: (_, cursor) =>
            Effect.succeed(
              RepositoryChanges.make({
                cursor,
                items: [changedIssue],
                backlog: false,
                nextPollAt: Option.none(),
              }),
            ),
          snapshot: () => Effect.fail(notFound),
        };
        yield* Effect.gen(function* () {
          const polling = yield* TestPolling;
          const items = yield* ItemProjectionReader;
          const cycle = yield* polling.poll(instance);
          assert.strictEqual(cycle.failures[0]?.errorTag, "GitHubItemNotFoundError");
          const projection = yield* items.get(gitHubItemKey(repository, 28));
          assert(Option.isSome(projection));
          assert(Option.isNone(projection.value.goneAt));
          const engine = yield* RunEngine;
          assert.strictEqual((yield* engine.inspect(runId)).run.state._tag, "Waiting");
        }).pipe(Effect.provide(processLayer(directory, detected)));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live.each(["edited", "timestamp only"] as const)(
    "refreshes an open issue after a 304 and deduplicates unchanged content (%s)",
    (change) =>
      Effect.gen(function* () {
        const { directory, github, instance, runId } = yield* startWithOpenIssue;
        const payload = { ...issue28.payload, updatedAt: closedAt };
        const updated =
          change === "edited"
            ? IssueSnapshot.make({
                contentHash: ContentHash.make("c".repeat(64)),
                payload: {
                  ...payload,
                  title: "Revised title",
                  body: "New requirements",
                  labels: { totalCount: 1, nodes: [{ name: "ready" }] },
                },
              })
            : IssueSnapshot.make({ contentHash: issue28.contentHash, payload });
        const restarted: GitHubPolling["Service"] = {
          ...github,
          snapshot: () => Effect.succeed(updated),
          checkOpenIssues: (_, open) =>
            Effect.sync(() => {
              assert.deepStrictEqual(open, [
                { number: GitHubItemNumber.make(28), updatedAt: Option.some(originalTime) },
              ]);
              return { missing: [], changed: [changedIssue] };
            }),
        };
        yield* Effect.gen(function* () {
          const polling = yield* TestPolling;
          const items = yield* ItemProjectionReader;
          const cycle = yield* polling.poll(instance);
          assert.deepStrictEqual(cycle.failures, []);
          assert.strictEqual(cycle.changedItems, 0);
          const projection = yield* items.get(gitHubItemKey(repository, 28));
          assert(Option.isSome(projection));
          assert.deepStrictEqual(projection.value.payload, updated.payload);
          const submission = cycle.submissions[0];
          assert(submission?._tag === "Claimed");
          assert.strictEqual(submission.runId === runId, change === "timestamp only");
        }).pipe(Effect.provide(processLayer(directory, restarted)));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("retries a missed close on the next poll if its periodic snapshot fails", () =>
    Effect.gen(function* () {
      const instance = yield* instanceWith([]);
      const cursors = memoryCursorStore();
      let checks = 0;
      let snapshots = 0;
      const github: GitHubPolling["Service"] = {
        labels: () =>
          Effect.succeed(checks === 0 ? emptyCatalog : RepositoryLabelsNotModified.make({})),
        changes: (_, cursor) =>
          Effect.succeed(RepositoryNotModified.make({ cursor, nextPollAt: Option.none() })),
        snapshot: (_, item) =>
          Effect.gen(function* () {
            assert.strictEqual(item.number, 28);
            snapshots += 1;
            if (snapshots === 1) {
              return yield* GitHubApiError.make({
                operation: "fetch-issue-snapshot",
                status: Option.some(502),
                message: "GitHub returned HTTP status 502",
              });
            }
            return closed;
          }),
        itemLabels: () => Effect.die("unused item labels"),
        baseRefHead: unmovedBaseRefHead,
        checkOpenIssues: () =>
          Effect.sync(() => {
            checks += 1;
            return {
              missing: [],
              changed: checks === 1 ? [] : [changedIssue],
            };
          }),
      };
      return yield* Effect.gen(function* () {
        const polling = yield* TestPolling;
        yield* polling.poll(instance);
        yield* TestClock.adjust("9 minutes");
        yield* polling.poll(instance);
        assert.strictEqual(checks, 1);
        assert.strictEqual(snapshots, 0);
        yield* TestClock.adjust("1 minute");
        yield* polling.poll(instance);
        assert.strictEqual(checks, 2);
        assert.strictEqual(snapshots, 1);
        yield* TestClock.adjust("1 minute");
        yield* polling.poll(instance);
        assert.strictEqual(checks, 2);
        assert.strictEqual(snapshots, 2);
        yield* polling.poll(instance);
        assert.strictEqual(snapshots, 2);
      }).pipe(
        Effect.provide(
          pollingTestLayer(
            github,
            [],
            undefined,
            undefined,
            cursors.store,
            undefined,
            projectedOpenIssue,
          ),
        ),
      );
    }),
  );

  it.effect(
    "keeps failed open-issue checks due through rate limits and applies the cooldown after recovery",
    () =>
      Effect.gen(function* () {
        const instance = yield* instanceWith([]);
        let requests = 0;
        const retryAt = DateTime.makeUnsafe(5 * 60_000);
        const github: GitHubPolling["Service"] = {
          labels: () => Effect.succeed(emptyCatalog),
          changes: (_, cursor) =>
            Effect.succeed(RepositoryNotModified.make({ cursor, nextPollAt: Option.none() })),
          snapshot: () => Effect.die("no Item changed"),
          itemLabels: () => Effect.die("unused item labels"),
          baseRefHead: unmovedBaseRefHead,
          checkOpenIssues: () =>
            Effect.gen(function* () {
              requests += 1;
              if (requests === 4) {
                return yield* GitHubRateLimitError.make({
                  operation: "find-missing-issues",
                  retryAt,
                  message: "GitHub rate limit reached",
                });
              }
              if (requests <= 3 || (requests >= 6 && requests <= 8)) {
                return yield* GitHubApiError.make({
                  operation: "find-missing-issues",
                  status: Option.some(502),
                  message: "GitHub returned HTTP status 502",
                });
              }
              return { missing: [], changed: [] };
            }),
        };
        return yield* Effect.gen(function* () {
          const polling = yield* TestPolling;
          const failed = yield* polling.poll(instance);
          assert.strictEqual(requests, 1);
          assert.deepStrictEqual(failed.failures, []);

          yield* TestClock.adjust("1 minute");
          const failedAgain = yield* polling.poll(instance);
          assert.strictEqual(requests, 2);
          assert.deepStrictEqual(failedAgain.failures, []);

          yield* TestClock.adjust("1 minute");
          const sustained = yield* polling.poll(instance);
          assert.strictEqual(requests, 3);
          assert.strictEqual(sustained.failures[0]?.errorTag, "GitHubApiError");
          assert.include(sustained.failures[0]?.message ?? "", "find-missing-issues");

          const paused = yield* polling.poll(instance);
          assert.strictEqual(requests, 4);
          assert.deepStrictEqual(paused.failures, sustained.failures);
          assert.deepStrictEqual(paused.nextPollAt, Option.some(retryAt));

          yield* TestClock.adjust("3 minutes");
          const recovered = yield* polling.poll(instance);
          assert.strictEqual(requests, 5);
          assert.deepStrictEqual(recovered.failures, []);

          yield* TestClock.adjust("9 minutes");
          const skipped = yield* polling.poll(instance);
          assert.strictEqual(requests, 5);
          assert.deepStrictEqual(skipped.failures, []);

          yield* TestClock.adjust("1 minute");
          for (let attempt = 1; attempt <= 3; attempt += 1) {
            const cycle = yield* polling.poll(instance);
            assert.strictEqual(requests, 5 + attempt);
            assert.strictEqual(cycle.failures.length, attempt === 3 ? 1 : 0);
          }

          const recoveredAgain = yield* polling.poll(instance);
          assert.strictEqual(requests, 9);
          assert.deepStrictEqual(recoveredAgain.failures, []);
        }).pipe(
          Effect.provide(
            pollingTestLayer(
              github,
              [],
              undefined,
              undefined,
              undefined,
              undefined,
              projectedOpenIssue,
            ),
          ),
        );
      }),
  );
});
