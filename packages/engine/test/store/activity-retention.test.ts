import { assert, it } from "@effect/vitest";
import { ActivitySequence } from "@usine/core/activity";
import type { InstanceDirectory } from "@usine/core/instance";
import { RepositoryName } from "@usine/core/repository";
import { DateTime, Effect, Layer, Option, Ref } from "effect";
import { TestClock } from "effect/testing";
import { ActivityLog } from "../../src/activity/activity.ts";
import { localSqliteLayer, observationLayer } from "../../src/database/local-sqlite.ts";
import {
  type AttemptPlan,
  engineLayer,
  executorLayer,
  polling,
  progressTimeout,
  withInstance,
} from "../support.ts";

const start = DateTime.makeUnsafe("2026-12-24T10:00:00Z");

/** Returns the times of the log's entries once it has `count` of them. */
const entriesOnce = Effect.fn("entriesOnce")(function* (count: number) {
  const log = yield* ActivityLog;
  const read = log.page({
    cursor: { _tag: "After", sequence: ActivitySequence.make(0) },
    limit: 10,
    scope: { _tag: "Instance" },
    categories: Option.none(),
    project: Option.none(),
    itemKey: Option.none(),
    run: Option.none(),
    failed: Option.none(),
  });
  const { entries } = yield* read.pipe(
    Effect.repeat({ until: (page) => page.entries.length === count, schedule: polling }),
    Effect.timeout(progressTimeout),
    TestClock.withLive,
  );
  return entries.map(({ at }) => at);
});

const setupMode = (directory: InstanceDirectory) => Effect.succeed(observationLayer(directory));
const runtime = (directory: InstanceDirectory) =>
  Effect.map(Ref.make<ReadonlyArray<AttemptPlan>>([]), (plans) =>
    engineLayer(directory, executorLayer(plans)),
  );

it.effect.each([
  ["setup mode", setupMode],
  ["the runtime", runtime],
] as const)("deletes expired entries at the start of %s and each day after", ([, compose]) =>
  withInstance((directory) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(start.epochMilliseconds);
      const expired = DateTime.subtract(start, { days: 91 });
      const expiring = DateTime.subtract(start, { days: 89, hours: 12 });
      const recent = DateTime.subtract(start, { days: 1 });
      yield* Effect.gen(function* () {
        const log = yield* ActivityLog;
        for (const at of [expired, expiring, recent])
          yield* log.append({
            event: { type: "item.closed", details: {} },
            at,
            actor: Option.none(),
            repository: Option.some(RepositoryName.make("acme/demo")),
            itemKey: Option.none(),
            run: Option.none(),
            loop: Option.none(),
            onceKey: Option.none(),
          });
      }).pipe(
        Effect.provide(ActivityLog.layer.pipe(Layer.provide(localSqliteLayer(directory)))),
        Effect.scoped,
      );
      const composition = yield* compose(directory);
      yield* Effect.gen(function* () {
        const atStart = yield* entriesOnce(2);
        assert.deepStrictEqual(atStart, [expiring, recent]);
        yield* TestClock.adjust("1 day");
        const nextDay = yield* entriesOnce(1);
        assert.deepStrictEqual(nextDay, [recent]);
      }).pipe(Effect.provide(composition));
    }),
  ),
);
