// @module-tag timing
import { assert, describe, it } from "@effect/vitest";
import { EditAndRetry } from "@usine/api/run";
import { AgentName } from "@usine/core/agent";
import type { RunId } from "@usine/core/run";
import { StepCompletion, StepResult } from "@usine/core/step/result";
import type { ItemLabelMutation } from "@usine/github/item-writer";
import { LoopEffects } from "@usine/engine/effects";
import { RunEngine } from "@usine/engine/engine";
import { layer as engineLayer } from "@usine/engine/local-sqlite";
import { ProjectionRevision, RunReader, type RunSnapshot } from "@usine/engine/run-reader";
import { StepExecutor } from "@usine/engine/step-executor";
import { Context, Effect, type FileSystem, Layer, Option, type Path, Ref } from "effect";
import { Operator } from "../../src/operator/operator.ts";
import { fixedInstanceLayer } from "../support/current-instance.ts";
import { writeInstanceFiles } from "../support/instance-folder.ts";
import { eventually } from "../support/leases.ts";
import { type RecordedApproval, testLayer } from "../support/operator.ts";
import { alwaysHoldsLayer, noCycleBudgets } from "../support/polling.ts";
import { catalogPools } from "../support/pools.ts";
import {
  agentMd,
  instanceYaml,
  loopMd,
  withFixture,
  workerA,
  workerB,
} from "../support/targeting.ts";

const model = ["claude", "claude-sonnet-4-6"] as const;

/**
 * Runs `use` after a Run of the Loop `app/work` succeeded with the Agent `dev`. The instance has the
 * workers worker-a and worker-b, both free, and the Agents `dev` and `other`. `targets` gives the
 * `workers` of the Loop and of each Agent.
 */
const withSucceededRun = <A, E, R>(
  targets: {
    readonly loop?: ReadonlyArray<string> | undefined;
    readonly dev?: ReadonlyArray<string> | undefined;
    readonly other?: ReadonlyArray<string> | undefined;
  },
  use: (fixture: {
    readonly runId: RunId;
    /** Runs the Run again with its own task and the Agent `name` of the running instance. */
    readonly runAgain: (name: string) => ReturnType<Operator["Service"]["runAgain"]>;
    /** Writes `changed` and reloads the instance. */
    readonly reload: (
      changed: ReadonlyArray<readonly [string, string]>,
    ) => Effect.Effect<void, never, FileSystem.FileSystem | Path.Path>;
    /** Returns the Run after it succeeded. */
    readonly succeeded: (runId: RunId) => Effect.Effect<RunSnapshot>;
    /** The Runs of the Item. */
    readonly runIds: Effect.Effect<ReadonlyArray<RunId>>;
  }) => Effect.Effect<A, E, R>,
) =>
  withFixture(
    [
      ["usine.yaml", instanceYaml([{ name: "worker-a" }, { name: "worker-b" }])],
      ["agents/dev.md", agentMd(...model, targets.dev)],
      ["agents/other.md", agentMd(...model, targets.other)],
      ["projects/app/loops/work.md", loopMd("dev", targets.loop)],
    ],
    {},
    ({ steps, instances, root, submissionFrom }) =>
      Effect.gen(function* () {
        const context = yield* Layer.build(
          engineLayer(root).pipe(
            Layer.provide([
              Layer.succeed(StepExecutor)({
                ...steps,
                execute: () =>
                  Effect.succeed(
                    StepCompletion.fromResult(StepResult.make({ message: "Done", facts: [] })),
                  ),
              }),
              catalogPools,
              alwaysHoldsLayer,
              LoopEffects.none,
            ]),
          ),
        );
        const engine = Context.get(context, RunEngine);
        const succeeded = (runId: RunId) =>
          eventually(engine.inspect(runId), ({ run }) => run.state._tag === "Succeeded").pipe(
            Effect.orDie,
          );
        const submission = yield* submissionFrom("app/work", 1);
        const submitted = yield* engine.submit(submission);
        assert(submitted._tag === "Claimed");
        const run = yield* succeeded(submitted.runId);

        const approved = yield* Ref.make<ReadonlyArray<RecordedApproval>>([]);
        const moved = yield* Ref.make<ItemLabelMutation | null>(null);
        const reads = yield* Ref.make(0);
        const revision = yield* Ref.make(Option.some(ProjectionRevision.make(1)));
        const runAgain = Effect.fn(function* (name: string) {
          const loaded = yield* instances.get;
          return yield* Effect.gen(function* () {
            const operator = yield* Operator;
            return yield* operator.runAgain(
              run.run.id,
              EditAndRetry.make({ task: run.task, agent: AgentName.make(name) }),
            );
          }).pipe(
            Effect.provide(
              testLayer(approved, moved, reads, revision, run, noCycleBudgets, {
                retry: () => Effect.die("unused"),
                intervene: () => Effect.die("unused"),
                runAgain: engine.runAgain,
              }).pipe(Layer.provide(fixedInstanceLayer(loaded))),
            ),
          );
        });
        return yield* use({
          runId: run.run.id,
          runAgain,
          reload: (changed) =>
            writeInstanceFiles(root, changed).pipe(Effect.andThen(instances.reload), Effect.orDie),
          succeeded,
          runIds: Context.get(context, RunReader)
            .forItems([run.itemKey])
            .pipe(
              Effect.map((runs) => runs.map((summary) => summary.run.id)),
              Effect.orDie,
            ),
        });
      }),
  );

describe("Run again with target workers", () => {
  // Catches a run again that opens a Run that no Worker can take.
  it.live("refuses an agent that has no worker in common with the loop, and opens no run", () =>
    withSucceededRun({ loop: ["worker-a"], other: ["worker-b"] }, ({ runId, runAgain, runIds }) =>
      Effect.gen(function* () {
        const refusal = yield* Effect.flip(runAgain("other"));
        assert(refusal._tag === "AgentWorkersDisjointError");
        assert.deepStrictEqual(refusal.loopWorkers, [workerA]);
        assert.deepStrictEqual(refusal.agentWorkers, [workerB]);
        const itemRuns = yield* runIds;
        assert.deepStrictEqual(itemRuns, [runId]);
      }),
    ),
  );

  // Catches a check that skips the run's own agent, which a configuration change can leave without a
  // worker of the loop.
  it.live("refuses the agent of the run after the loop moves to another worker and agent", () =>
    withSucceededRun(
      { loop: ["worker-b"], dev: ["worker-b"] },
      ({ runId, runAgain, reload, runIds }) =>
        Effect.gen(function* () {
          yield* reload([["projects/app/loops/work.md", loopMd("other", ["worker-a"])]]);
          const refusal = yield* Effect.flip(runAgain("dev"));
          assert(refusal._tag === "AgentWorkersDisjointError");
          assert.strictEqual(refusal.agent, "dev");
          assert.deepStrictEqual(refusal.loopWorkers, [workerA]);
          assert.deepStrictEqual(refusal.agentWorkers, [workerB]);
          const itemRuns = yield* runIds;
          assert.deepStrictEqual(itemRuns, [runId]);
        }),
    ),
  );

  // Catches a refusal of an agent that a Worker of the Loop can run. Both Workers are free and
  // worker-a comes first, so only the targets send the Run to worker-b.
  it.live.each([
    { targets: "lists that overlap", loop: ["worker-b"], other: ["worker-a", "worker-b"] },
    { targets: "a loop without workers", loop: undefined, other: ["worker-b"] },
    { targets: "an agent without workers", loop: ["worker-b"], other: undefined },
  ])("opens a run on a worker that both allow, for $targets", ({ loop, other }) =>
    withSucceededRun({ loop, other }, ({ runAgain, succeeded }) =>
      Effect.gen(function* () {
        const opened = yield* runAgain("other");
        assert(opened._tag === "Claimed");
        const { attempts } = yield* succeeded(opened.runId);
        assert.deepStrictEqual(
          attempts.map(({ agent: name, worker }) => `${name} on ${worker}`),
          ["other on worker-b"],
        );
      }),
    ),
  );
});
