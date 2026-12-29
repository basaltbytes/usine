// @module-tag timing
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { PullRequestGrowth } from "@usine/api/needs";
import { CycleLimit } from "@usine/core/cycle-budget";
import { DedupKey, Event, EventId } from "@usine/core/event";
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
import { gitHubPlugin } from "@usine/plugin-github";
import { DateTime, Effect, FileSystem, Layer, Option } from "effect";
import { sqliteTempDirectory } from "../../../tooling/test/sqlite.mts";
import { pullRequestProgressFor } from "../src/operator/needs/progress.ts";
import { pullRequestSizesLayer } from "../src/pull-request-sizes.ts";
import { alwaysHoldsLayer } from "./support/polling.ts";
import { catalogPools } from "./support/pools.ts";
import {
  sizedPullRequest,
  sizedPullRequestKey as itemKey,
  sizeOf as size,
} from "./support/pull-request-size.ts";
import { repository } from "./support/reconcile.ts";
import { attachedSourcesLayer, gitHubTestSource } from "./support/sources.ts";
import { submission } from "./local-worker/support.ts";
import { waitForState } from "./support/triggers.ts";

const worker = WorkerName.make("local");
const occupied = Effect.succeed({ worker, kind: "local", release: Effect.void } as const);

/** Completes every step at once. */
const executor = Layer.succeed(StepExecutor)({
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
    Effect.succeed(StepCompletion.fromResult(StepResult.make({ message: "Done", facts: [] }))),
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

const review = Effect.fn("review")(function* (round: number) {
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
    }),
  );
});

describe("the growth of a pull request at its cycle budget", () => {
  // Catches a size that isn't recorded when a run opens, or that a later run replaces, and an
  // entry that compares the pull request with something else than the first run of the cycle.
  it.live("compares the size at the first run of the cycle with the size now", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const folder = yield* fs.makeTempDirectoryScoped({
        directory: sqliteTempDirectory(),
        prefix: "usine-growth-",
      });
      const runtime = engineLayer(InstanceDirectory.make(folder)).pipe(
        Layer.provide([catalogPools, executor, alwaysHoldsLayer, LoopEffects.none]),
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
