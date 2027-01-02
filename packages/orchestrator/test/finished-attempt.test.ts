// @module-tag timing
import { assert, it } from "@effect/vitest";
import { Agent } from "@usine/core/agent";
import { BrainSpec, ModelId } from "@usine/core/agent/brain";
import type { AttemptId } from "@usine/core/attempt";
import { type AttemptFailure, InfraFailure } from "@usine/core/attempt/failure";
import type { InstanceDirectory } from "@usine/core/instance";
import { RunId } from "@usine/core/run";
import { StepCompletion, StepResult } from "@usine/core/step/result";
import { LoopEffects } from "@usine/engine/effects";
import { RunEngine } from "@usine/engine/engine";
import { layer as engineLayer } from "@usine/engine/local-sqlite";
import { StepExecutor } from "@usine/engine/step-executor";
import { Context, Deferred, Effect, Layer, Option, Result } from "effect";
import { eventually, progressTimeout } from "./support/leases.ts";
import { alwaysHoldsLayer } from "./support/polling.ts";
import { catalogPools } from "./support/pools.ts";
import {
  agentMd,
  instanceYaml,
  loopMd,
  submissionOf,
  withFixture,
  workerA,
} from "./support/targeting.ts";

const completed = (message: string) =>
  StepCompletion.fromResult(StepResult.make({ message, facts: [] }));

/**
 * Opens a Run of `agent` whose Attempt runs on worker-a when its engine stops, then starts an engine
 * on `steps` that finds `stored` as the result of that Attempt. `execute` runs a later Attempt.
 * `reserved` has the Runs that asked for a worker slot since the restart.
 */
const restartAfterFinish = Effect.fn("restartAfterFinish")(function* (options: {
  readonly root: InstanceDirectory;
  readonly steps: StepExecutor["Service"];
  readonly agent: Agent;
  readonly stored: Result.Result<StepCompletion, AttemptFailure>;
  readonly execute?: StepExecutor["Service"]["execute"];
}) {
  const { root, steps, agent, stored } = options;
  const engineOn = (executor: StepExecutor["Service"]) =>
    Layer.build(
      engineLayer(root).pipe(
        Layer.provide([
          Layer.succeed(StepExecutor)(executor),
          catalogPools,
          alwaysHoldsLayer,
          LoopEffects.none,
        ]),
      ),
    ).pipe(Effect.map((context) => Context.get(context, RunEngine)));

  const executed = yield* Deferred.make<AttemptId>();
  const { runId, finished } = yield* Effect.gen(function* () {
    const engine = yield* engineOn({
      ...steps,
      reserve: () =>
        Effect.succeed({ worker: workerA, kind: "ssh" as const, release: Effect.void }),
      execute: ({ attempt }) =>
        Deferred.succeed(executed, attempt.id).pipe(Effect.andThen(Effect.never)),
    });
    const submitted = yield* engine.submit(submissionOf(agent, 1, "app/work"));
    assert(submitted._tag === "Claimed");
    const attemptId = yield* Deferred.await(executed).pipe(Effect.timeout(progressTimeout));
    return { runId: submitted.runId, finished: attemptId };
  }).pipe(Effect.scoped);

  const reserved: Array<RunId> = [];
  const engine = yield* engineOn({
    ...steps,
    reserve: (id, submission, worker) =>
      Effect.suspend(() => {
        reserved.push(id);
        return steps.reserve(id, submission, worker);
      }),
    isLive: () => Effect.succeed(false),
    outcome: (attemptId) =>
      Effect.succeed(attemptId === finished ? Option.some(stored) : Option.none()),
    recover: () => Effect.succeed("found" as const),
    interrupt: () => Effect.void,
    execute: options.execute ?? (() => Effect.die("the finished attempt must not run again")),
  });
  return { engine, runId, finished, reserved };
});

/** Waits until the Run succeeds, and asserts that it did so with `finished` alone and no slot. */
const assertSettledWithoutSlot = Effect.fn("assertSettledWithoutSlot")(function* ({
  engine,
  runId,
  finished,
  reserved,
}: Effect.Success<ReturnType<typeof restartAfterFinish>>) {
  const settled = yield* eventually(
    engine.inspect(runId),
    ({ run }) => run.state._tag === "Succeeded",
  );
  assert.deepStrictEqual(
    settled.attempts.map(({ id }) => id),
    [finished],
  );
  assert.deepStrictEqual(reserved, []);
});

// Catches an instance without target workers where a finished attempt stays Running after a restart,
// because only a paused worker can run the model that the agent had when the run opened.
it.live("settles a finished attempt when the instance has no targets", () =>
  withFixture(
    [
      [
        "usine.yaml",
        instanceYaml([
          {
            name: "worker-a",
            destination: "a.example",
            gateway: "opencode-go, openai-responses",
            paused: true,
          },
          { name: "worker-b", destination: "b.example", gateway: "openai-responses" },
        ]),
      ],
      ["agents/dev.md", agentMd("opencode", "openai/gpt-5")],
      ["projects/app/loops/work.md", loopMd("dev")],
    ],
    { kind: "ssh" },
    ({ steps, root, agentOf }) =>
      Effect.gen(function* () {
        // Before the restart, worker-a runs the attempt with the model that the agent had then.
        const dev = yield* agentOf("dev");
        const brain = BrainSpec.make({ ...dev.brain, model: ModelId.make("opencode-go/glm-5.3") });
        const restarted = yield* restartAfterFinish({
          root,
          steps,
          agent: Agent.make({ ...dev, brain }),
          stored: Result.succeed(completed("Done before the restart")),
        });
        yield* assertSettledWithoutSlot(restarted);
      }),
  ),
);

/** An instance whose agent is limited to worker-a, while worker-b is free. */
const limitedToWorkerA = (paused: boolean) =>
  [
    ["usine.yaml", instanceYaml([{ name: "worker-b" }, { name: "worker-a", paused }])],
    ["agents/dev.md", agentMd("codex", "gpt-5", ["worker-a"])],
    ["projects/app/loops/work.md", loopMd("dev")],
  ] as const;

// Catches a run that stays Running until its paused worker is unpaused.
it.live("settles a finished attempt of a run limited to a paused worker", () =>
  withFixture(limitedToWorkerA(true), {}, ({ steps, root, agentOf }) =>
    Effect.gen(function* () {
      const restarted = yield* restartAfterFinish({
        root,
        steps,
        agent: yield* agentOf("dev"),
        stored: Result.succeed(completed("Done before the restart")),
      });
      yield* assertSettledWithoutSlot(restarted);
    }),
  ),
);

// Catches a run that stays Running until another run frees a slot of its worker.
it.live("settles a finished attempt of a run limited to a full worker", () =>
  withFixture(limitedToWorkerA(false), {}, ({ steps, root, agentOf }) =>
    Effect.gen(function* () {
      const agent = yield* agentOf("dev");
      const other = yield* steps.reserve(
        RunId.make("other-run"),
        submissionOf(agent, 2, "app/work"),
        Option.none(),
      );
      assert.strictEqual(other.worker, workerA);
      const restarted = yield* restartAfterFinish({
        root,
        steps,
        agent,
        stored: Result.succeed(completed("Done before the restart")),
      });
      yield* assertSettledWithoutSlot(restarted);
    }),
  ),
);

// Catches a next attempt that starts without a slot after a stored failure, or on a worker outside
// the run's targets.
it.live("waits for a slot on the run's worker to retry after a stored failure", () =>
  withFixture(limitedToWorkerA(false), {}, ({ steps, status, root, agentOf }) =>
    Effect.gen(function* () {
      const agent = yield* agentOf("dev");
      const other = yield* steps.reserve(
        RunId.make("other-run"),
        submissionOf(agent, 2, "app/work"),
        Option.none(),
      );
      assert.strictEqual(other.worker, workerA);
      const { engine, runId, finished, reserved } = yield* restartAfterFinish({
        root,
        steps,
        agent,
        stored: Result.fail(
          InfraFailure.make({ message: "The worker lost its disk", cause: "disk" }),
        ),
        execute: () => Effect.succeed(completed("Done by the retry")),
      });

      yield* eventually(status.queue, (queue) => queue.some((queued) => queued.runId === runId));
      const waiting = yield* engine.inspect(runId);
      assert.deepStrictEqual(
        waiting.attempts.map(({ id, outcome }) => [id, Option.map(outcome, ({ _tag }) => _tag)]),
        [[finished, Option.some("Failed")]],
      );

      yield* other.release;
      const settled = yield* eventually(
        engine.inspect(runId),
        ({ run }) => run.state._tag === "Succeeded",
      );
      assert.deepStrictEqual(
        settled.attempts.map(({ worker }) => worker),
        [workerA, workerA],
      );
      assert.deepStrictEqual(reserved, [runId]);
    }),
  ),
);
