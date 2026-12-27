// @module-tag timing
import { assert, it } from "@effect/vitest";
import { type AttemptFailure, InfraFailure } from "@usine/core/attempt/failure";
import type { InstanceDirectory } from "@usine/core/instance";
import type { RunId } from "@usine/core/run";
import { Context, Effect, Exit, Layer, Option, Scope } from "effect";
import { RunEngine } from "../src/engine/engine.ts";
import { StepExecutor } from "../src/step-executor.ts";
import { engineLayer, slottedExecutor, submission, waitFor, withInstance } from "./support.ts";

/** Builds an engine whose Attempts never get past `preparation`, so no agent starts. */
const startEngine = Effect.fn("test.startEngine")(function* (
  directory: InstanceDirectory,
  preparation: Effect.Effect<never, AttemptFailure>,
) {
  const parent = yield* Scope.Scope;
  const scope = yield* Scope.fork(parent);
  const { executor } = yield* slottedExecutor([]);
  const executorServices = yield* Layer.build(executor);
  const base = Context.get(executorServices, StepExecutor);
  const services = yield* Scope.provide(
    Layer.build(
      engineLayer(directory, Layer.succeed(StepExecutor)({ ...base, execute: () => preparation })),
    ),
    scope,
  );
  return { engine: Context.get(services, RunEngine), stop: Scope.close(scope, Exit.void) };
});

const startTags = (attempts: ReadonlyArray<{ readonly start: Option.Option<{ _tag: string }> }>) =>
  attempts.map(({ start }) =>
    Option.match(start, { onNone: () => "none", onSome: ({ _tag }) => _tag }),
  );

it.live(
  "keeps all three tries of a Run whose preparation three restarts cut, and counts preparations that fail by themselves",
  () =>
    withInstance((directory) =>
      Effect.scoped(
        Effect.gen(function* () {
          const first = yield* startEngine(directory, Effect.never);
          const accepted = yield* first.engine.submit(submission({ number: 41 }));
          assert(accepted._tag === "Claimed");
          const runId: RunId = accepted.runId;
          yield* waitFor(first.engine, runId, ({ attempts }) => attempts.length === 1);
          yield* first.stop;
          for (const started of [2, 3]) {
            const { engine, stop } = yield* startEngine(directory, Effect.never);
            yield* waitFor(engine, runId, ({ attempts }) => attempts.length === started);
            yield* stop;
          }

          const third = yield* startEngine(directory, Effect.never);
          const { attempts, run } = yield* waitFor(
            third.engine,
            runId,
            (snapshot) => snapshot.attempts.length === 4,
          );
          assert.strictEqual(run.state._tag, "Running");
          assert.deepStrictEqual(startTags(attempts), [
            "Event",
            "AfterRestart",
            "AfterRestart",
            "AfterRestart",
          ]);
          yield* third.stop;

          const failing = yield* startEngine(
            directory,
            InfraFailure.make({ message: "The machine didn't answer", cause: "test" }),
          );
          const failed = yield* waitFor(
            failing.engine,
            runId,
            (snapshot) => snapshot.run.state._tag === "Failed",
          );
          assert.deepStrictEqual(startTags(failed.attempts.slice(4)), [
            "AfterRestart",
            "InfraRetry",
            "InfraRetry",
          ]);
        }),
      ),
    ),
);
