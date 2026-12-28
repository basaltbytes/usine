// @module-tag timing
import { assert, describe, it } from "@effect/vitest";
import { UsineConfig } from "@usine/config/factory";
import { AttemptId } from "@usine/core/attempt";
import { ChangeBus, changeBusLayer } from "@usine/core/changes";
import { RunId } from "@usine/core/run";
import { ImageDigest, WorkerName } from "@usine/core/worker";
import { StepExecutor } from "@usine/engine/step-executor";
import { Executor, ExecutorOperationError, fullPreflight } from "@usine/executor";
import { SshWorkers } from "@usine/executor/ssh";
import { Context, Effect, Layer, Option, Ref, Schema } from "effect";
import { sshStepExecutorLayer } from "../src/ssh.ts";
import { WorkerStatus } from "../src/worker-status.ts";
import { submission } from "./local-worker/support.ts";
import { fixedConfigLayer } from "./support/current-instance.ts";
import { testExecution } from "./support/execution.ts";
import { testAppLayer } from "./support/github-app.ts";
import { schedulerTestLayer } from "./support/sources.ts";
import { startupChecked } from "./support/startup-checks.ts";

const worker = WorkerName.make("eu-1");
const movedDigest = ImageDigest.make(`sha256:${"bb".repeat(32)}`);

const sink = {
  append: () => Effect.void,
  salvage: () => Effect.void,
  comments: () => Effect.void,
  outOfMemory: () => Effect.void,
  transcript: Effect.succeed([]),
  windows: Effect.die("no windows"),
  checkoutAcquired: Effect.void,
};

describe("the image digest of a Worker", () => {
  it.effect("publishes the Worker when the preparation of an Attempt changes its image", () =>
    Effect.gen(function* () {
      const bus = yield* ChangeBus;
      const digests = yield* Ref.make<ReadonlyMap<WorkerName, ImageDigest>>(new Map());
      const latest = yield* Ref.make(ImageDigest.make(`sha256:${"aa".repeat(32)}`));
      const config = yield* Schema.decodeEffect(UsineConfig)({
        version: 1,
        repos: [{ name: "acme/demo" }],
        workers: [{ name: worker, kind: "ssh", destination: "usine@eu-1", root: "/srv/usine" }],
      });
      const executor = Layer.mock(Executor)({
        kind: "ssh",
        preflight: () => Effect.succeed(fullPreflight),
        prepare: () =>
          Ref.get(latest).pipe(
            Effect.flatMap((digest) => Ref.set(digests, new Map([[worker, digest]]))),
            Effect.andThen(
              ExecutorOperationError.make({
                operation: "prepare",
                message: "The test stops at preparation",
                cause: new Error("stop"),
              }),
            ),
          ),
      });
      const context = yield* Layer.build(
        sshStepExecutorLayer(config, []).pipe(
          Layer.provide(schedulerTestLayer),
          Layer.provide(executor),
          Layer.provide(
            Layer.succeed(SshWorkers)({
              addWorker: () => Effect.void,
              removeWorker: () => Effect.void,
              imageDigests: Ref.get(digests),
            }),
          ),
          Layer.provide(fixedConfigLayer(config)),
          Layer.provide(testAppLayer),
        ),
      ).pipe(Effect.flatMap(startupChecked));
      const steps = Context.get(context, StepExecutor);
      const noticesOf = (run: string) =>
        Effect.gen(function* () {
          const runId = RunId.make(run);
          const lease = yield* steps.reserve(runId, submission(1), Option.none());
          const before = (yield* bus.open).revision;
          const attemptId = AttemptId.make(`${run}/execute/1`);
          yield* steps
            .execute(testExecution({ runId, attemptId, worker, reattach: false }), sink)
            .pipe(Effect.flip);
          const { history } = yield* bus.open;
          yield* lease.release;
          return history.filter(
            ({ revision, changes }) =>
              revision > before &&
              changes.some(({ target }) => target.kind === "worker" && target.id === worker),
          ).length;
        });

      const first = yield* noticesOf("run-first");
      const unchanged = yield* noticesOf("run-unchanged");
      yield* Ref.set(latest, movedDigest);
      const moved = yield* noticesOf("run-moved");
      assert.deepStrictEqual({ first, unchanged, moved }, { first: 1, unchanged: 0, moved: 1 });
      const current = yield* Context.get(context, WorkerStatus).imageDigests;
      assert.strictEqual(current.get(worker), movedDigest);
    }).pipe(Effect.scoped, Effect.provide(changeBusLayer)),
  );
});
