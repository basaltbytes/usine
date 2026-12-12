import { gitHubItemKey } from "@usine/github/item";
import { assert, describe, it } from "@effect/vitest";
import { UsineConfig } from "@usine/config/factory";
import { LoadedInstance } from "@usine/config/instance";
import { AttemptId } from "@usine/core/attempt";
import { RepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { StepName } from "@usine/core/step";
import {
  StepOutput,
  StepOutputName,
  StepOutputSha256,
  StepOutputType,
} from "@usine/core/step/output";
import { EnginePersistenceError } from "@usine/engine/engine";
import { StepOutputContext, StepOutputStore } from "@usine/engine/step-outputs";
import { memoryStepOutputLayer } from "@usine/engine/step-outputs/memory";
import { Context, DateTime, Effect, Layer, Option, Ref, Schema, Stream } from "effect";
import { TestClock } from "effect/testing";
import { CurrentInstance } from "../src/current-instance/current-instance.ts";
import { OutputRetention } from "../src/output-retention.ts";

const repository = RepositoryName.make("acme/widgets");
const output = StepOutput.make({
  name: StepOutputName.make("walkthrough"),
  type: StepOutputType.make("balade.walkthrough"),
  commit: Option.none(),
  content: { title: "Walk through" },
  size: 24,
  sha256: StepOutputSha256.make("c".repeat(64)),
});
// Item 42 closed at the test clock's start, and item 43 five days later.
const closedAt: ReadonlyMap<string, DateTime.Utc> = new Map([
  [gitHubItemKey(repository, 42), DateTime.makeUnsafe(0)],
  [gitHubItemKey(repository, 43), DateTime.makeUnsafe(5 * 86_400_000)],
]);
const attemptOf = (item: number) => AttemptId.make(`attempt-${item}`);

/** The memory store, whose first `failures` prunes fail. */
const storeLayer = (failures: number) =>
  Layer.effect(
    StepOutputStore,
    Effect.gen(function* () {
      const store = yield* StepOutputStore;
      const remaining = yield* Ref.make(failures);
      return StepOutputStore.of({
        ...store,
        prune: (closedBefore) =>
          Ref.getAndUpdate(remaining, (count) => count - 1).pipe(
            Effect.flatMap((count) =>
              count > 0
                ? Effect.fail(
                    EnginePersistenceError.make({
                      operation: "prune step outputs",
                      cause: "the database is locked",
                    }),
                  )
                : store.prune(closedBefore),
            ),
          ),
      });
    }),
  ).pipe(
    Layer.provide(
      memoryStepOutputLayer(
        () => Effect.succeed(true),
        (item) => Effect.succeed(Option.fromUndefinedOr(closedAt.get(item))),
      ),
    ),
  );

/** An instance whose `output_retention_days` is the value of `days` at each read. */
const instanceLayer = (days: Ref.Ref<number | undefined>) => {
  const get = Ref.get(days).pipe(
    Effect.flatMap((value) =>
      Schema.decodeEffect(UsineConfig)({
        version: 1,
        repos: [],
        settings: value === undefined ? {} : { output_retention_days: value },
      }),
    ),
    Effect.map((config) =>
      LoadedInstance.make({
        config,
        agents: [],
        invalidAgents: [],
        loops: [],
        quarantinedLoops: [],
        warnings: [],
      }),
    ),
    Effect.orDie,
  );
  return Layer.succeed(CurrentInstance)({
    get,
    changes: Stream.die("this test never watches the instance"),
    commit: () => Effect.die("this test never writes configuration"),
    reload: Effect.die("this test's instance is never reloaded"),
    writes: Effect.succeed([]),
    registerWorkers: () => Effect.void,
  });
};

/** Starts the retention job, which runs its first pass at once. */
const startRetention = (days: Ref.Ref<number | undefined>) =>
  Layer.build(OutputRetention.layer.pipe(Layer.provide(instanceLayer(days)))).pipe(
    Effect.map((services) => Context.get(services, OutputRetention)),
  );

const writeOutputs = Effect.gen(function* () {
  const store = yield* StepOutputStore;
  for (const item of [42, 43])
    yield* store.write(
      StepOutputContext.make({
        attemptId: attemptOf(item),
        runId: RunId.make(`run-${item}`),
        stepName: StepName.make("run"),
        repository,
        itemKey: gitHubItemKey(repository, item),
      }),
      [output],
    );
});

/** Returns the items whose output body the store still keeps. */
const keptItems = Effect.gen(function* () {
  const store = yield* StepOutputStore;
  const kept: Array<number> = [];
  for (const item of [42, 43]) {
    const read = yield* store.read(attemptOf(item), output.name).pipe(Effect.result);
    if (read._tag === "Success" && Option.isSome(read.success)) kept.push(item);
  }
  return kept;
});

describe("OutputRetention", () => {
  it.effect("deletes no output body while settings.output_retention_days is unset", () =>
    Effect.gen(function* () {
      yield* writeOutputs;
      const days = yield* Ref.make<number | undefined>(undefined);
      const retention = yield* startRetention(days);
      yield* TestClock.adjust("30 days");
      const pruned = yield* retention.prune;
      assert.strictEqual(pruned, 0);
      const kept = yield* keptItems;
      assert.deepStrictEqual(kept, [42, 43]);
    }).pipe(Effect.scoped, Effect.provide(storeLayer(0))),
  );

  it.effect("deletes, every hour, the bodies of items closed longer than the setting", () =>
    Effect.gen(function* () {
      yield* writeOutputs;
      const days = yield* Ref.make<number | undefined>(7);
      const retention = yield* startRetention(days);
      yield* TestClock.adjust("6 days");
      const early = yield* keptItems;
      assert.deepStrictEqual(early, [42, 43]);
      // The pass at day 7 minus an hour keeps item 42, which closed less than seven days earlier.
      yield* TestClock.adjust("23 hours");
      const justBefore = yield* keptItems;
      assert.deepStrictEqual(justBefore, [42, 43]);
      // Day 7 plus an hour: item 42 has been closed for longer than seven days.
      yield* TestClock.adjust("2 hours");
      const afterFirst = yield* keptItems;
      assert.deepStrictEqual(afterFirst, [43]);
      const again = yield* retention.prune;
      assert.strictEqual(again, 0);
      yield* TestClock.adjust("5 days");
      const afterSecond = yield* keptItems;
      assert.deepStrictEqual(afterSecond, []);
      const refs = yield* (yield* StepOutputStore).list(
        gitHubItemKey(repository, 42),
        Option.none(),
      );
      assert.deepStrictEqual(
        refs.map(({ prunedAt }) => Option.isSome(prunedAt)),
        [true],
      );
    }).pipe(Effect.scoped, Effect.provide(storeLayer(0))),
  );

  it.effect("runs its first pass at startup", () =>
    Effect.gen(function* () {
      yield* writeOutputs;
      yield* TestClock.adjust("8 days");
      const days = yield* Ref.make<number | undefined>(7);
      yield* startRetention(days);
      yield* TestClock.adjust("1 minute");
      const kept = yield* keptItems;
      assert.deepStrictEqual(kept, [43]);
    }).pipe(Effect.scoped, Effect.provide(storeLayer(0))),
  );

  it.effect("applies a changed setting at the next hourly pass", () =>
    Effect.gen(function* () {
      yield* writeOutputs;
      const days = yield* Ref.make<number | undefined>(undefined);
      yield* startRetention(days);
      yield* TestClock.adjust("8 days");
      const unset = yield* keptItems;
      assert.deepStrictEqual(unset, [42, 43]);
      yield* Ref.set(days, 7);
      yield* TestClock.adjust("1 hour");
      const seven = yield* keptItems;
      assert.deepStrictEqual(seven, [43]);
      yield* Ref.set(days, 1);
      yield* TestClock.adjust("1 hour");
      const one = yield* keptItems;
      assert.deepStrictEqual(one, []);
    }).pipe(Effect.scoped, Effect.provide(storeLayer(0))),
  );

  it.effect("retries a failed pass at the next hourly pass", () =>
    Effect.gen(function* () {
      yield* writeOutputs;
      yield* TestClock.adjust("8 days");
      const days = yield* Ref.make<number | undefined>(7);
      yield* startRetention(days);
      yield* TestClock.adjust("1 minute");
      const afterFailure = yield* keptItems;
      assert.deepStrictEqual(afterFailure, [42, 43]);
      yield* TestClock.adjust("1 hour");
      const afterRetry = yield* keptItems;
      assert.deepStrictEqual(afterRetry, [43]);
    }).pipe(Effect.scoped, Effect.provide(storeLayer(1))),
  );
});
