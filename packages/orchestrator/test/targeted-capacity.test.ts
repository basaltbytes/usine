// @module-tag timing
import { assert, describe, it } from "@effect/vitest";
import { ProviderCapacityFailure } from "@usine/core/attempt/failure";
import { RunId } from "@usine/core/run";
import { StepCompletion, StepResult } from "@usine/core/step/result";
import type { WorkerName } from "@usine/core/worker";
import { LoopEffects } from "@usine/engine/effects";
import { CredentialHolders, RunEngine } from "@usine/engine/engine";
import { layer as engineLayer } from "@usine/engine/local-sqlite";
import { StepExecutor } from "@usine/engine/step-executor";
import { Context, Duration, Effect, Layer, Option } from "effect";
import { TestClock } from "effect/testing";
import { writeInstanceFiles } from "./support/instance-folder.ts";
import { eventually } from "./support/leases.ts";
import { catalogPools } from "./support/pools.ts";
import { alwaysHoldsLayer } from "./support/polling.ts";
import {
  agentMd,
  instanceYaml,
  loopMd,
  withFixture,
  workerA,
  workerB,
} from "./support/targeting.ts";

type Fixture = Parameters<Parameters<typeof withFixture>[2]>[0];

/**
 * Runs `use` with an engine on the scheduler of an instance that has `files`. The provider refuses
 * the first Attempt without a reset time, so that its group is tested again after 5 minutes, and
 * then answers. The clock stands still unless a test adjusts it. `attempted` has the Run and the
 * Worker of each Attempt.
 */
const withRefusedFirst = <A, E, R>(
  files: ReadonlyArray<readonly [string, string]>,
  options: Pick<Parameters<typeof withFixture>[1], "kind">,
  use: (
    fixture: Fixture & {
      readonly engine: RunEngine["Service"];
      readonly attempted: ReadonlyArray<{ readonly runId: RunId; readonly worker: WorkerName }>;
      /** Submits an Event of the Loop `name` and returns the Run that it opens. */
      readonly submit: (name: string, second: number) => Effect.Effect<RunId>;
      /** Waits until `runId` has the state `state`. */
      readonly reaches: (runId: RunId, state: string) => Effect.Effect<void>;
      /** Waits until exactly `runIds` wait for the one capacity group. */
      readonly waitFor: (runIds: ReadonlyArray<RunId>) => Effect.Effect<void>;
      /** Waits until the scheduler's queue has exactly `runIds`. */
      readonly queued: (runIds: ReadonlyArray<RunId>) => Effect.Effect<void>;
    },
  ) => Effect.Effect<A, E, R>,
) =>
  withFixture(
    files,
    {
      ...options,
      executor: {
        isLive: () => Effect.succeed(false),
        outcome: () => Effect.succeedNone,
        cancel: () => Effect.void,
      },
    },
    (fixture) =>
      Effect.gen(function* () {
        const attempted: Array<{ readonly runId: RunId; readonly worker: WorkerName }> = [];
        const steps = StepExecutor.of({
          ...fixture.steps,
          execute: ({ run, attempt }) =>
            Effect.suspend(() => {
              attempted.push({ runId: run.id, worker: attempt.worker });
              return attempted.length === 1
                ? ProviderCapacityFailure.make({
                    message: "The provider is at capacity",
                    resetsAt: Option.none(),
                  })
                : Effect.succeed(
                    StepCompletion.fromResult(StepResult.make({ message: "done", facts: [] })),
                  );
            }),
        });
        const context = yield* Layer.build(
          engineLayer(fixture.root).pipe(
            Layer.provide([
              Layer.succeed(StepExecutor)(steps),
              Layer.succeed(CredentialHolders)(fixture.holders),
              catalogPools,
              alwaysHoldsLayer,
              LoopEffects.none,
            ]),
          ),
        );
        const engine = Context.get(context, RunEngine);
        // The scheduler and SQLite progress in real time, while the backoff follows the test clock.
        const becomes = <B, E2>(read: Effect.Effect<B, E2>, until: (value: B) => boolean) =>
          eventually(read, until).pipe(TestClock.withLive, Effect.orDie, Effect.asVoid);
        const sameRuns = (left: ReadonlyArray<RunId>, right: ReadonlyArray<RunId>) =>
          left.length === right.length && left.every((runId) => right.includes(runId));
        return yield* use({
          ...fixture,
          engine,
          attempted,
          submit: (name, second) =>
            Effect.gen(function* () {
              const submission = yield* fixture.submissionFrom(name, second);
              const submitted = yield* engine.submit(submission);
              assert(submitted._tag === "Claimed");
              return submitted.runId;
            }).pipe(Effect.orDie),
          reaches: (runId, state) =>
            becomes(engine.inspect(runId), ({ run }) => run.state._tag === state),
          waitFor: (runIds) =>
            becomes(
              engine.capacityWaits,
              (waits) => waits.length === 1 && sameRuns(waits[0]?.runIds ?? [], runIds),
            ),
          queued: (runIds) =>
            becomes(fixture.status.queue, (queue) =>
              sameRuns(
                queue.map(({ runId }) => runId),
                runIds,
              ),
            ),
        });
      }),
  );

/** Takes a slot of a Run of the Loop `name`, so that other Runs wait for it. */
const occupy = ({ steps, submissionFrom }: Fixture, name: string) =>
  Effect.flatMap(submissionFrom(name, 9), (submission) =>
    steps.reserve(RunId.make("run-busy"), submission, Option.none()),
  );

describe("a Run that waits for its Worker in a capacity group", () => {
  // Both tests catch a Run that keeps its group to itself while it waits for a Worker, so that a Run
  // that has a free Worker never tests the provider.
  it.effect("lets a Run with a free Worker behind the same Gateway test the provider", () =>
    withRefusedFirst(
      [
        [
          "usine.yaml",
          instanceYaml([
            { name: "worker-a", destination: "a.example", gateway: "anthropic-messages" },
            { name: "worker-b", destination: "b.example", gateway: "anthropic-messages" },
          ]),
        ],
        ["agents/dev.md", agentMd("claude", "claude-sonnet-4-6")],
        ["projects/app/loops/only-a.md", loopMd("dev", ["worker-a"])],
        ["projects/app/loops/any.md", loopMd("dev")],
      ],
      { kind: "ssh" },
      (fixture) =>
        Effect.gen(function* () {
          const { attempted, submit, reaches, waitFor, queued } = fixture;
          const targeted = yield* submit("app/only-a", 1);
          yield* waitFor([targeted]);
          const other = yield* submit("app/any", 2);
          yield* waitFor([targeted, other]);
          const busy = yield* occupy(fixture, "app/only-a");
          assert.strictEqual(busy.worker, workerA);

          yield* TestClock.adjust(Duration.minutes(5));
          yield* reaches(other, "Succeeded");
          yield* queued([targeted]);
          assert.deepStrictEqual(attempted, [
            { runId: targeted, worker: workerA },
            { runId: other, worker: workerB },
          ]);

          yield* busy.release;
          yield* reaches(targeted, "Succeeded");
          assert.deepStrictEqual(attempted.slice(2), [{ runId: targeted, worker: workerA }]);
        }),
    ),
  );

  it.effect("lets another Run test the provider after a reload moves it to a paused Worker", () =>
    withRefusedFirst(
      [
        ["usine.yaml", instanceYaml([{ name: "worker-a" }, { name: "worker-b", paused: true }])],
        ["agents/dev.md", agentMd("codex", "gpt-5")],
        ["projects/app/loops/moved.md", loopMd("dev")],
        ["projects/app/loops/any.md", loopMd("dev")],
      ],
      {},
      (fixture) =>
        Effect.gen(function* () {
          const { attempted, submit, reaches, waitFor, queued, instances, root } = fixture;
          const moved = yield* submit("app/moved", 1);
          yield* waitFor([moved]);
          const other = yield* submit("app/any", 2);
          yield* waitFor([moved, other]);
          const busy = yield* occupy(fixture, "app/any");
          assert.strictEqual(busy.worker, workerA);
          yield* TestClock.adjust(Duration.minutes(5));
          yield* queued([moved, other]);

          yield* writeInstanceFiles(root, [
            ["projects/app/loops/moved.md", loopMd("dev", ["worker-b"])],
          ]);
          yield* instances.reload;
          yield* busy.release;
          yield* reaches(other, "Succeeded");
          yield* queued([moved]);

          yield* writeInstanceFiles(root, [["projects/app/loops/moved.md", loopMd("dev")]]);
          yield* instances.reload;
          yield* reaches(moved, "Succeeded");
          assert.deepStrictEqual(attempted, [
            { runId: moved, worker: workerA },
            { runId: other, worker: workerA },
            { runId: moved, worker: workerA },
          ]);
        }),
    ),
  );
});
