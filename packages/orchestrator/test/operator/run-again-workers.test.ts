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
import { Context, Effect, Layer, Option, Ref } from "effect";
import { Operator } from "../../src/operator/operator.ts";
import { fixedInstanceLayer } from "../support/current-instance.ts";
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
 * Runs `use` after a Run of the Loop `app/work`, which targets `loopWorkers`, succeeded with the
 * Agent `dev`. The instance has the workers worker-a and worker-b, both free, and the Agent `other`,
 * which targets `agentWorkers`. `use` gets the Run and what a run again with `other` returns.
 */
const withSucceededRun = <A, E, R>(
  loopWorkers: ReadonlyArray<string> | undefined,
  agentWorkers: ReadonlyArray<string> | undefined,
  use: (fixture: {
    readonly runId: RunId;
    readonly runAgain: ReturnType<Operator["Service"]["runAgain"]>;
    /** Returns the Run after it succeeded. */
    readonly succeeded: (runId: RunId) => Effect.Effect<RunSnapshot>;
    /** The Runs of the Item. */
    readonly runIds: Effect.Effect<ReadonlyArray<RunId>>;
  }) => Effect.Effect<A, E, R>,
) =>
  withFixture(
    [
      ["usine.yaml", instanceYaml([{ name: "worker-a" }, { name: "worker-b" }])],
      ["agents/dev.md", agentMd(...model)],
      ["agents/other.md", agentMd(...model, agentWorkers)],
      ["projects/app/loops/work.md", loopMd("dev", loopWorkers)],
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
        const loaded = yield* instances.get;
        const runAgain = Effect.gen(function* () {
          const operator = yield* Operator;
          return yield* operator.runAgain(
            run.run.id,
            EditAndRetry.make({ task: run.task, agent: AgentName.make("other") }),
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
        return yield* use({
          runId: run.run.id,
          runAgain,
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
    withSucceededRun(["worker-a"], ["worker-b"], ({ runId, runAgain, runIds }) =>
      Effect.gen(function* () {
        const refusal = yield* Effect.flip(runAgain);
        assert(refusal._tag === "AgentWorkersDisjointError");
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
    { targets: "lists that overlap", loop: ["worker-b"], agent: ["worker-a", "worker-b"] },
    { targets: "a loop without workers", loop: undefined, agent: ["worker-b"] },
    { targets: "an agent without workers", loop: ["worker-b"], agent: undefined },
  ])("opens a run on a worker that both allow, for $targets", ({ loop, agent }) =>
    withSucceededRun(loop, agent, ({ runAgain, succeeded }) =>
      Effect.gen(function* () {
        const opened = yield* runAgain;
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
