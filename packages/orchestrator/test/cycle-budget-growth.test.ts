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
import { gitHubPullRequest } from "@usine/github/items";
import { GitHubApiError } from "@usine/github/github-app";
import type { PullRequestReading, TriggerSource } from "@usine/plugin/source";
import { gitHubPlugin } from "@usine/plugin-github";
import { schedulePlugin } from "@usine/plugin-schedule";
import { DateTime, Deferred, Effect, FileSystem, identity, Layer, Option, Struct } from "effect";
import { sqliteTempDirectory } from "../../../tooling/test/sqlite.mts";
import { pullRequestProgressFor } from "../src/operator/needs/progress.ts";
import { CiFixRecheck } from "../src/ci/fix-recheck.ts";
import { SourceFailures } from "../src/plugins/source/failures.ts";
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
import { attachedSourcesLayer, gitHubTestSource } from "./support/sources.ts";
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

/** Provides sources whose GitHub source reads `github` and the sizes that `pullRequest` returns. */
const sizingSources = (
  github: GitHubPolling["Service"],
  pullRequest: NonNullable<TriggerSource["pullRequest"]>,
) => {
  const { plugin, source } = gitHubTestSource(github);
  return attachedSourcesLayer(
    [gitHubPlugin, schedulePlugin],
    [{ plugin, source: { ...source, pullRequest } }],
  );
};

const stored = size(412, 30, "a");
const pushed = size(900, 60, "b");

/** Fails to evaluate against the pushed pull request, which has no label. */
const firstLabelCondition = 'item.labels.nodes[0].name == "in-review"';

const negativeAdditions = Option.map((reading: PullRequestReading) => ({
  ...reading,
  size: Object.assign({}, reading.size, { additions: -1 }),
}));

interface QueuedCase {
  readonly recheck: string;
  readonly ciFailureHead?: Submission["ciFailureHead"];
  /** What the plugin answers for the pushed pull request, from its valid reading. */
  readonly answer?: (
    reading: Option.Option<PullRequestReading>,
  ) => Option.Option<PullRequestReading>;
  /** The `if:` of the loop; `true` by default. */
  readonly triggerIf?: string;
  /** Whether GitHub fails the recheck's read. */
  readonly unreadable?: boolean;
  /** The size that the queued run records. */
  readonly recorded: Option.Option<PullRequestSize>;
  /** The keys of the failures that the sources report afterwards. */
  readonly failures?: ReadonlyArray<string>;
}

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
  overrides: Partial<Pick<Submission, "loop" | "ciFailureHead" | "cycleLimit">> = {},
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

  // Catches a queued run that records the size from before the run that it waited for, also when
  // the plugin has no valid size for the pull request as it is now, and one that records no size
  // when the recheck couldn't read the pull request. Also catches a queued run that records the
  // stored size when the recheck read the pull request but couldn't evaluate the condition.
  it.live.each<QueuedCase>([
    { recheck: "of a trigger match reads a size", recorded: Option.some(pushed) },
    {
      recheck: "of a CI fix reads a size",
      ciFailureHead: Option.some(pushed.head),
      recorded: Option.some(pushed),
    },
    {
      recheck: "of a trigger match reads an invalid size",
      answer: negativeAdditions,
      recorded: Option.none(),
      failures: ["supervisor:handler:pullRequest"],
    },
    {
      recheck: "of a trigger match reads no size",
      answer: () => Option.none(),
      recorded: Option.none(),
    },
    {
      recheck: "of a trigger match can't read the pull request",
      unreadable: true,
      recorded: Option.some(stored),
    },
    {
      recheck: "of a trigger match reads a size but can't evaluate the condition",
      triggerIf: firstLabelCondition,
      recorded: Option.some(pushed),
    },
    {
      recheck: "of a trigger match reads an invalid size and can't evaluate the condition",
      triggerIf: firstLabelCondition,
      answer: negativeAdditions,
      recorded: Option.none(),
      failures: ["supervisor:handler:pullRequest"],
    },
  ])("records the size of a queued run when the recheck $recheck", (queued) =>
    Effect.gen(function* () {
      const {
        answer = identity,
        ciFailureHead = Option.none(),
        triggerIf = "true",
        failures = [],
      } = queued;
      const payload = PullRequestPayload.make({
        ...(yield* sizedPayload(pushed)),
        labels: { totalCount: 0, nodes: [] },
      });
      const github: GitHubPolling["Service"] = {
        ...unusedGitHub,
        snapshot: () =>
          queued.unreadable === true
            ? Effect.fail(
                GitHubApiError.make({
                  operation: "fetch-pull-request-snapshot",
                  status: Option.some(503),
                  message: "GitHub is unavailable",
                }),
              )
            : Effect.succeed(
                PullRequestSnapshot.make({
                  payload,
                  contentHash: ContentHash.make("c".repeat(64)),
                }),
              ),
      };
      const attached = sizingSources(github, (stream, observed) => {
        const reading = gitHubPullRequest(stream, observed);
        return Option.exists(reading, (seen) => seen.size.head === pushed.head)
          ? answer(reading)
          : reading;
      });
      const queuedLoop = LoopFile.make({
        ...pullRequestLoop,
        trigger: Trigger.make({ on: pullRequestStream.name, if: Source.make(triggerIf) }),
      });
      const loaded = LoadedInstance.make({ ...(yield* instance), loops: [queuedLoop] });
      const condition = triggerConditionLayer.pipe(
        Layer.provide([itemProjectionReaderLayer, CiFixRecheck.layer]),
        Layer.provide([
          Layer.succeed(GitHubPolling, github),
          celWithStreams,
          appIdentityKind,
          fixedInstanceLayer(loaded),
        ]),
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
        Layer.provideMerge(attached),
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
          [Option.some(stored), queued.recorded],
        );
        const [, opened] = recorded;
        assert(opened !== undefined);
        yield* waitForState(engine, opened.runId, "Succeeded");
        const reported = yield* SourceFailures.use(({ current }) => current);
        assert.deepStrictEqual(
          reported.map(({ failure }) => failure.key),
          failures,
        );
      }).pipe(Effect.provide(runtime));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // Catches a size read for a run that has no reservation to record it on, which reports the
  // failure of a handler that nothing needed.
  it.live("doesn't ask the source for the size of a run without a cycle limit", () =>
    Effect.gen(function* () {
      const directory = yield* temporaryInstance;
      const broken = sizingSources(unusedGitHub, () => {
        throw new Error("Unknown payload");
      });
      const runtime = engineLayer(directory).pipe(
        Layer.provide([
          catalogPools,
          executorAfter(Effect.void),
          alwaysHoldsLayer,
          LoopEffects.none,
        ]),
        Layer.provide(pullRequestSizesLayer),
        Layer.provideMerge(broken),
      );
      yield* Effect.gen(function* () {
        const engine = yield* RunEngine;
        const failures = SourceFailures.use(({ current }) => current);
        yield* observe(stored);
        const unlimited = yield* review(1, { cycleLimit: Option.none() });
        assert(unlimited._tag === "Claimed");
        yield* waitForState(engine, unlimited.runId, "Succeeded");
        const healthy = yield* failures;
        assert.deepStrictEqual(healthy, []);

        const limited = yield* review(2);
        assert(limited._tag === "Claimed");
        const reported = yield* waitForProgress(failures, (current) => current.length > 0);
        assert.deepStrictEqual(
          reported.map(({ failure }) => failure.key),
          ["supervisor:handler:pullRequest"],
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
