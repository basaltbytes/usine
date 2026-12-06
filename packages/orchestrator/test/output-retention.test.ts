import { assert, describe, it } from "@effect/vitest";
import { UsineConfig } from "@usine/config/factory";
import { AttemptId } from "@usine/core/attempt";
import { ItemNumber } from "@usine/core/item";
import { RepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { StepName } from "@usine/core/step";
import {
  StepOutput,
  StepOutputName,
  StepOutputSha256,
  StepOutputType,
} from "@usine/core/step/output";
import { StepOutputContext, StepOutputStore } from "@usine/engine/step-outputs";
import { memoryStepOutputLayer } from "@usine/engine/step-outputs/memory";
import { DateTime, Effect, Layer, Option, Schema } from "effect";
import { TestClock } from "effect/testing";
import { OutputRetention } from "../src/output-retention.ts";
import { fixedConfigLayer } from "./support/current-instance.ts";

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
const closedAt: ReadonlyMap<number, DateTime.Utc> = new Map([
  [42, DateTime.makeUnsafe(0)],
  [43, DateTime.makeUnsafe(5 * 86_400_000)],
]);
const attemptOf = (item: number) => AttemptId.make(`attempt-${item}`);

/** The retention job on an instance with `output_retention_days`, or without it when undefined. */
const retentionLayer = (days: number | undefined) =>
  Layer.unwrap(
    Effect.map(
      Schema.decodeEffect(UsineConfig)({
        version: 1,
        repos: [],
        settings: days === undefined ? {} : { output_retention_days: days },
      }),
      (config) => OutputRetention.layer.pipe(Layer.provide(fixedConfigLayer(config))),
    ),
  ).pipe(
    Layer.provideMerge(
      memoryStepOutputLayer(
        () => Effect.succeed(true),
        (_, item) => Effect.succeed(Option.fromUndefinedOr(closedAt.get(item))),
      ),
    ),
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
        itemNumber: Option.some(ItemNumber.make(item)),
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
      yield* TestClock.adjust("30 days");
      const pruned = yield* (yield* OutputRetention).prune;
      assert.strictEqual(pruned, 0);
      const kept = yield* keptItems;
      assert.deepStrictEqual(kept, [42, 43]);
    }).pipe(Effect.provide(retentionLayer(undefined))),
  );

  it.effect("deletes, every hour, the bodies of items closed longer than the setting", () =>
    Effect.gen(function* () {
      yield* writeOutputs;
      yield* TestClock.adjust("6 days");
      const early = yield* keptItems;
      assert.deepStrictEqual(early, [42, 43]);
      // Day 7 plus an hour: item 42 has been closed for longer than seven days.
      yield* TestClock.adjust("25 hours");
      const afterFirst = yield* keptItems;
      assert.deepStrictEqual(afterFirst, [43]);
      const again = yield* (yield* OutputRetention).prune;
      assert.strictEqual(again, 0);
      yield* TestClock.adjust("5 days");
      const afterSecond = yield* keptItems;
      assert.deepStrictEqual(afterSecond, []);
      const refs = yield* (yield* StepOutputStore).list(
        repository,
        ItemNumber.make(42),
        Option.none(),
      );
      assert.deepStrictEqual(
        refs.map(({ prunedAt }) => Option.isSome(prunedAt)),
        [true],
      );
    }).pipe(Effect.provide(retentionLayer(7))),
  );
});
