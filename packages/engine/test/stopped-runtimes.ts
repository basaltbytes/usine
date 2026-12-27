import { assert } from "@effect/vitest";
import type { InstanceDirectory } from "@usine/core/instance";
import { Context, Effect, Exit, Layer, Ref, Scope } from "effect";
import { RunEngine } from "../src/engine/engine.ts";
import type { Submission } from "../src/engine/submission.ts";
import {
  type AttemptPlan,
  engineLayer,
  executorLayer,
  stepResult,
  submission,
  waitFor,
} from "./support.ts";

/** Runs one Attempt to success on Worker `local`, then closes that runtime. */
export const deliverOneAttempt = (directory: InstanceDirectory, number: number) =>
  Effect.gen(function* () {
    const plans = yield* Ref.make<ReadonlyArray<AttemptPlan>>([
      Effect.succeed(stepResult("delivered before the restart")),
    ]);
    const scope = yield* Scope.make();
    const services = yield* Scope.provide(
      Layer.build(engineLayer(directory, executorLayer(plans))),
      scope,
    );
    const engine = Context.get(services, RunEngine);
    const accepted = yield* engine.submit(submission({ number }));
    assert(accepted._tag === "Claimed");
    const delivered = yield* waitFor(
      engine,
      accepted.runId,
      ({ run }) => run.state._tag === "Succeeded",
    );
    yield* Scope.close(scope, Exit.void);
    return delivered;
  });

/** Starts the first Attempt of each submission, then stops the runtime while their parent tasks run. */
export const stopDuringAttempts = (
  directory: InstanceDirectory,
  submissions: ReadonlyArray<Submission>,
) =>
  Effect.gen(function* () {
    const plans = yield* Ref.make<ReadonlyArray<AttemptPlan>>(submissions.map(() => Effect.never));
    const scope = yield* Scope.make();
    const services = yield* Scope.provide(
      Layer.build(engineLayer(directory, executorLayer(plans))),
      scope,
    );
    const engine = Context.get(services, RunEngine);
    const running = yield* Effect.forEach(submissions, (pending) =>
      Effect.gen(function* () {
        const accepted = yield* engine.submit(pending);
        assert(accepted._tag === "Claimed");
        const started = yield* waitFor(
          engine,
          accepted.runId,
          ({ attempts }) => attempts.length === 1,
        );
        return started.attempts;
      }),
    );
    yield* Scope.close(scope, Exit.void);
    return running.flat();
  });
