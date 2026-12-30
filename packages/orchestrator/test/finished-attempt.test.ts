// @module-tag timing
import { assert, it } from "@effect/vitest";
import { Agent } from "@usine/core/agent";
import { BrainSpec, ModelId } from "@usine/core/agent/brain";
import type { AttemptId } from "@usine/core/attempt";
import { StepCompletion, StepResult } from "@usine/core/step/result";
import { LoopEffects } from "@usine/engine/effects";
import { RunEngine } from "@usine/engine/engine";
import { layer as engineLayer } from "@usine/engine/local-sqlite";
import { StepExecutor } from "@usine/engine/step-executor";
import { Context, Deferred, Effect, Layer, Option, Result } from "effect";
import { eventually } from "./support/leases.ts";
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

// Catches an instance without target workers where a finished attempt stays Running after a restart,
// because only a paused worker can run the model that the agent had when the run opened.
it.live("settles a finished attempt on any free worker when the instance has no targets", () =>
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
        const executed = yield* Deferred.make<AttemptId>();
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

        // Before the restart, worker-a runs the attempt with the model that the agent had then.
        const dev = yield* agentOf("dev");
        const brain = BrainSpec.make({ ...dev.brain, model: ModelId.make("opencode-go/glm-5.3") });
        const runId = yield* Effect.gen(function* () {
          const engine = yield* engineOn({
            ...steps,
            reserve: () =>
              Effect.succeed({ worker: workerA, kind: "ssh" as const, release: Effect.void }),
            execute: ({ attempt }) =>
              Deferred.succeed(executed, attempt.id).pipe(Effect.andThen(Effect.never)),
          });
          const submitted = yield* engine.submit(
            submissionOf(Agent.make({ ...dev, brain }), 1, "app/work"),
          );
          assert(submitted._tag === "Claimed");
          yield* Deferred.await(executed);
          return submitted.runId;
        }).pipe(Effect.scoped);

        const finished = yield* Deferred.await(executed);
        const result = StepResult.make({ message: "Done before the restart", facts: [] });
        const engine = yield* engineOn({
          ...steps,
          isLive: () => Effect.succeed(false),
          outcome: (attemptId) =>
            Effect.succeed(
              attemptId === finished
                ? Option.some(Result.succeed(StepCompletion.fromResult(result)))
                : Option.none(),
            ),
          recover: () => Effect.succeed("found" as const),
          interrupt: () => Effect.void,
          execute: () => Effect.die("the finished attempt must not run again"),
        });
        const settled = yield* eventually(
          engine.inspect(runId),
          ({ run }) => run.state._tag === "Succeeded",
        );
        assert.deepStrictEqual(
          settled.attempts.map(({ id }) => id),
          [finished],
        );
      }),
  ),
);
