// @module-tag timing
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { PullRequestGrowth } from "@usine/api/needs";
import { LoadedInstance } from "@usine/config/instance";
import { LoopFile } from "@usine/config/loop";
import { Trigger } from "@usine/config/stream";
import { CycleLimit } from "@usine/core/cycle-budget";
import { DedupKey, Event, EventId } from "@usine/core/event";
import { Source } from "@usine/core/expression";
import { InstanceDirectory } from "@usine/core/instance";
import type { PullRequestSize } from "@usine/core/pull-request";
import { CommitSha } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { StepCompletion, StepResult } from "@usine/core/step/result";
import { WorkerName } from "@usine/core/worker";
import { CycleBudgets } from "@usine/engine/cycle-budget";
import { LoopEffects } from "@usine/engine/effects";
import { RunEngine, Submission } from "@usine/engine/engine";
import { ItemProjectionReader, ItemProjectionWriter } from "@usine/engine/item-projection";
import { layer as engineLayer } from "@usine/engine/local-sqlite";
import { StepExecutor } from "@usine/engine/step-executor";
import {
  ChangedPullRequest,
  ContentHash,
  GitHubPolling,
  PullRequestPayload,
  PullRequestSnapshot,
  RepositoryChanges,
} from "@usine/github/polling";
import { gitHubPlugin } from "@usine/plugin-github";
import { DateTime, Deferred, Effect, FileSystem, Layer, Logger, Option, Struct } from "effect";
import { sqliteTempDirectory } from "../../../tooling/test/sqlite.mts";
import { pullRequestProgressFor } from "../src/operator/needs/progress.ts";
import { CiFixRecheck } from "../src/ci/fix-recheck.ts";
import { pullRequestSizesLayer } from "../src/pull-request-sizes.ts";
import { triggerConditionLayer } from "../src/trigger-condition.ts";
import { fixedInstanceLayer } from "./support/current-instance.ts";
import { appIdentityKind } from "./support/github-app.ts";
import {
  alwaysHoldsLayer,
  itemProjectionReaderLayer,
  TestPolling,
  unmovedBaseRefHead,
} from "./support/polling.ts";
import { catalogPools } from "./support/pools.ts";
import {
  sizedPayload,
  sizedPullRequest,
  sizedPullRequestKey as itemKey,
  sizeOf as size,
} from "./support/pull-request-size.ts";
import { instance, loop, repository, waitForProgress } from "./support/reconcile.ts";
import { attachedSourcesLayer, gitHubSourcesLayer, gitHubTestSource } from "./support/sources.ts";
import { celWithStreams, pullRequestStream } from "./support/streams.ts";
import { submission } from "./local-worker/support.ts";
import { claimedRun, emptyLabelCatalog, runtimeLayer, waitForState } from "./support/triggers.ts";

const worker = WorkerName.make("local");
const occupied = Effect.succeed({ worker, kind: "local", release: Effect.void } as const);

/** Completes every step once `finish` succeeds. */
const executorAfter = (finish: Effect.Effect<void>) =>
  Layer.succeed(StepExecutor)({
    workers: Effect.succeed([worker]),
    isLive: () => Effect.succeed(false),
    outcome: () => Effect.succeedNone,
    recover: () => Effect.succeed("found" as const),
    intervene: () => Effect.void,
    occupy: () => occupied,
    sweep: Effect.void,
    discard: () => Effect.void,
    reserve: () => occupied,
    interrupt: () => Effect.void,
    execute: () =>
      finish.pipe(
        Effect.as(StepCompletion.fromResult(StepResult.make({ message: "Done", facts: [] }))),
      ),
  });

const sources = attachedSourcesLayer(
  [gitHubPlugin],
  [
    gitHubTestSource({
      itemLabels: () => Effect.die("unused"),
      baseRefHead: () => Effect.die("unused"),
      checkOpenIssues: () => Effect.die("unused"),
      changes: () => Effect.die("unused"),
      labels: () => Effect.die("unused"),
      snapshot: () => Effect.die("unused"),
    }),
  ],
);

/** Stores the pull request as a poll does. */
const observe = Effect.fn("observe")(function* (
  seen: PullRequestSize,
  reviews: ReadonlyArray<string> = [],
) {
  const items = yield* ItemProjectionWriter;
  const pullRequest = yield* sizedPullRequest(seen, reviews);
  yield* items.upsert(pullRequest);
});

const review = Effect.fn("review")(function* (
  round: number,
  overrides: Partial<Pick<Submission, "loop" | "ciFailureHead">> = {},
) {
  const engine = yield* RunEngine;
  const id = `review-${round}`;
  return yield* engine.submit(
    Submission.make({
      ...submission(1),
      event: Event.make({
        id: EventId.make(id),
        dedupKey: DedupKey.make(id),
        payload: {},
        receivedAt: DateTime.makeUnsafe("2026-12-29T10:00:00Z"),
      }),
      repository,
      itemKey,
      cycleLimit: Option.some(CycleLimit.make(2)),
      ...overrides,
    }),
  );
});

/** A loop on every open pull request. */
const pullRequestLoop = LoopFile.make({
  ...loop,
  trigger: Trigger.make({ on: pullRequestStream.name, if: Source.make("true") }),
});

const unusedGitHub: GitHubPolling["Service"] = {
  itemLabels: () => Effect.die("unused"),
  baseRefHead: unmovedBaseRefHead,
  checkOpenIssues: () => Effect.succeed({ missing: [], changed: [] }),
  changes: () => Effect.die("unused"),
  labels: () => Effect.succeed(emptyLabelCatalog),
  snapshot: () => Effect.die("unused"),
};

const temporaryInstance = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const folder = yield* fs.makeTempDirectoryScoped({
    directory: sqliteTempDirectory(),
    prefix: "usine-growth-",
  });
  return InstanceDirectory.make(folder);
});

describe("the growth of a pull request at its cycle budget", () => {
  // Catches a size that isn't recorded when a run opens, or that a later run replaces, and an
  // entry that compares the pull request with something else than the first run of the cycle.
  it.live("compares the size at the first run of the cycle with the size now", () =>
    Effect.gen(function* () {
      const directory = yield* temporaryInstance;
      const runtime = engineLayer(directory).pipe(
        Layer.provide([
          catalogPools,
          executorAfter(Effect.void),
          alwaysHoldsLayer,
          LoopEffects.none,
        ]),
        Layer.provide(pullRequestSizesLayer),
        Layer.provideMerge(sources),
      );
      yield* Effect.gen(function* () {
        const engine = yield* RunEngine;
        const budgets = yield* CycleBudgets;
        const readProgress = yield* pullRequestProgressFor;
        const items = yield* ItemProjectionReader;
        const sizes = [size(412, 30, "a"), size(800, 60, "b")] as const;
        for (const [index, seen] of sizes.entries()) {
          yield* observe(seen);
          const opened = yield* review(index + 1);
          assert(opened._tag === "Claimed");
          yield* waitForState(engine, opened.runId, "Succeeded");
        }
        const url = `https://github.com/${repository}/pull/815#pullrequestreview-`;
        const now = size(1303, 116, "c");
        yield* observe(now, [`${url}1`, `${url}2`]);
        const blocked = yield* review(3);
        assert.strictEqual(blocked._tag, "CycleBlocked");

        const recorded = yield* budgets.runSizes(itemKey);
        assert.deepStrictEqual(
          recorded.map((run) => run.size),
          sizes.map((seen) => Option.some(seen)),
        );
        const progress = yield* readProgress(items, budgets, itemKey);
        assert.deepStrictEqual(progress, {
          growth: PullRequestGrowth.make({ first: sizes[0], current: now, factor: 3.2 }),
          latestReviewUrl: `${url}2`,
        });
      }).pipe(Effect.provide(runtime));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // Catches a queued run that records the size from before the run that it waited for.
  it.live.each([
    { kind: "trigger match", ciFailureHead: Option.none() },
    { kind: "CI fix", ciFailureHead: Option.some(CommitSha.make("b".repeat(40))) },
  ])("records the size that the recheck of a queued $kind read", ({ ciFailureHead }) =>
    Effect.gen(function* () {
      const stored = size(412, 30, "a");
      const pushed = size(900, 60, "b");
      const payload = yield* sizedPayload(pushed);
      const github = Layer.succeed(GitHubPolling)({
        ...unusedGitHub,
        snapshot: () =>
          Effect.succeed(
            PullRequestSnapshot.make({ payload, contentHash: ContentHash.make("c".repeat(64)) }),
          ),
      });
      const loaded = LoadedInstance.make({ ...(yield* instance), loops: [pullRequestLoop] });
      const condition = triggerConditionLayer.pipe(
        Layer.provide([itemProjectionReaderLayer, CiFixRecheck.layer]),
        Layer.provide(gitHubSourcesLayer),
        Layer.provide([github, celWithStreams, appIdentityKind, fixedInstanceLayer(loaded)]),
      );
      const finishFirst = yield* Deferred.make<void>();
      const directory = yield* temporaryInstance;
      const runtime = engineLayer(directory).pipe(
        Layer.provide([
          catalogPools,
          finishFirst.pipe(Deferred.await, executorAfter),
          condition,
          LoopEffects.none,
        ]),
        Layer.provide(pullRequestSizesLayer),
        Layer.provide(sources),
      );
      yield* Effect.gen(function* () {
        const engine = yield* RunEngine;
        const budgets = yield* CycleBudgets;
        yield* observe(stored);
        const first = yield* review(1, { loop: pullRequestLoop.name });
        assert(first._tag === "Claimed");
        yield* waitForState(engine, first.runId, "Running");
        const second = yield* review(2, { loop: pullRequestLoop.name, ciFailureHead });
        assert.strictEqual(second._tag, "Queued");

        yield* Deferred.succeed(finishFirst, undefined);
        const recorded = yield* waitForProgress(
          budgets.runSizes(itemKey),
          (runs) => runs.length === 2,
        );
        assert.deepStrictEqual(
          recorded.map((run) => run.size),
          [Option.some(stored), Option.some(pushed)],
        );
      }).pipe(Effect.provide(runtime));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // Catches an upgrade after which a poll doesn't store the review URLs that it now reads, or
  // opens a run for a pull request whose content didn't change.
  it.live("links the latest review of a budget that was used up before the upgrade", () =>
    Effect.gen(function* () {
      const url = `https://github.com/${repository}/pull/815#pullrequestreview-7`;
      const reviewed = yield* sizedPayload(size(800, 60, "b"), [url]);
      const { totalCount, nodes } = reviewed.reviews;
      const beforeUpgrade = PullRequestPayload.make({
        ...reviewed,
        reviews: { totalCount, nodes: nodes.map((node) => Struct.omit(node, ["url"])) },
      });
      const snapshotOf = (payload: PullRequestPayload, hash: string) =>
        PullRequestSnapshot.make({ payload, contentHash: ContentHash.make(hash.repeat(64)) });
      const opened = yield* sizedPayload(size(412, 30, "a"));
      let current = snapshotOf(opened, "a");
      const github: GitHubPolling["Service"] = {
        ...unusedGitHub,
        changes: (_repository, cursor) =>
          Effect.succeed(
            RepositoryChanges.make({
              cursor,
              items: [
                ChangedPullRequest.make({
                  number: 815,
                  updatedAt: DateTime.makeUnsafe(reviewed.updatedAt),
                }),
              ],
              backlog: false,
              nextPollAt: Option.none(),
            }),
          ),
        snapshot: () => Effect.sync(() => current),
      };
      const oneRun = LoopFile.make({ ...pullRequestLoop, maxCycles: CycleLimit.make(1) });
      const loaded = LoadedInstance.make({ ...(yield* instance), loops: [oneRun] });
      const directory = yield* temporaryInstance;
      const runtime = runtimeLayer(directory, github, executorAfter(Effect.void)).pipe(
        Layer.provideMerge(sources),
      );
      yield* Effect.gen(function* () {
        const engine = yield* RunEngine;
        const polling = yield* TestPolling;
        const budgets = yield* CycleBudgets;
        const items = yield* ItemProjectionReader;
        const progress = yield* pullRequestProgressFor;
        const claimed = yield* polling.poll(loaded);
        const runId = claimedRun(claimed);
        yield* waitForState(engine, runId, "Succeeded");
        current = snapshotOf(beforeUpgrade, "b");
        const blocked = yield* polling.poll(loaded);
        assert.deepStrictEqual(
          blocked.submissions.map(({ _tag }) => _tag),
          ["CycleBlocked"],
        );
        const asked = yield* budgets.asks;
        assert.deepStrictEqual(
          asked.map((ask) => ask.itemKey),
          [itemKey],
        );
        const unlinked = yield* progress(items, budgets, itemKey);
        assert.deepStrictEqual(unlinked, { growth: null, latestReviewUrl: null });

        current = snapshotOf(reviewed, "b");
        yield* polling.poll(loaded);
        const linked = yield* progress(items, budgets, itemKey);
        assert.deepStrictEqual(linked, { growth: null, latestReviewUrl: url });
        const asks = yield* budgets.asks;
        assert.deepStrictEqual(asks, asked);
        const runs = yield* budgets.runSizes(itemKey);
        assert.deepStrictEqual(runs, [{ runId, size: Option.none() }]);
      }).pipe(Effect.provide(runtime));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // Catches growth since a later run, for a cycle that started before the upgrade, and a log line
  // for every read of the overview.
  it.effect("shows no growth when the first run has no size, and logs it once", () => {
    const logs: Array<unknown> = [];
    const logger = Logger.make<unknown, void>(({ logLevel, message }) => {
      if (logLevel === "Info") logs.push(message);
    });
    return Effect.gen(function* () {
      const stored = yield* sizedPullRequest(size(1303, 116, "c"));
      const items = { ...(yield* ItemProjectionReader), get: () => Effect.succeedSome(stored) };
      const runId = RunId.make("first");
      const budgets = {
        runSizes: () =>
          Effect.succeed([
            { runId, size: Option.none() },
            { runId: RunId.make("second"), size: Option.some(size(412, 30, "b")) },
          ]),
      };
      const progress = yield* pullRequestProgressFor;
      for (let read = 0; read < 2; read++) {
        const { growth } = yield* progress(items, budgets, itemKey);
        assert.isNull(growth);
      }
      assert.deepStrictEqual(logs, [
        ["The first run of the cycle recorded no size; growth isn't shown", { itemKey, runId }],
      ]);
    }).pipe(Effect.provide([sources, itemProjectionReaderLayer, Logger.layer([logger])]));
  });

  // Catches a factor for growth that the entry shouldn't call out, or one divided by zero.
  it.each([
    { first: 400, now: 600, factor: null },
    { first: 400, now: 601, factor: 1.5 },
    { first: 400, now: 100, factor: null },
    { first: 0, now: 50, factor: null },
  ])("from $first to $now added lines has the factor $factor", ({ first, now, factor }) => {
    const growth = PullRequestGrowth.between(size(first, 0, "a"), size(now, 0, "b"));
    assert.strictEqual(growth.factor, factor);
  });
});
