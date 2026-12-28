// @module-tag timing
import { assert, describe, it } from "@effect/vitest";
import { UsineConfig } from "@usine/config/factory";
import { AttemptId } from "@usine/core/attempt";
import { ChangeBus, changeBusLayer } from "@usine/core/changes";
import { RunId } from "@usine/core/run";
import { ContainerImage, ImageDigest, WorkerName } from "@usine/core/worker";
import { StepExecutor } from "@usine/engine/step-executor";
import {
  Executor,
  ExecutorOperationError,
  fullPreflight,
  WorkerCapabilityError,
  WorkerMachines,
} from "@usine/executor";
import { SshWorkers } from "@usine/executor/ssh";
import { Context, Deferred, Effect, Fiber, Layer, Option, Queue, Ref, Schema } from "effect";
import { TestClock } from "effect/testing";
import { CurrentInstance } from "../src/current-instance/current-instance.ts";
import { sshStepExecutorLayer } from "../src/ssh.ts";
import { WorkerStatus } from "../src/worker-status.ts";
import { submission } from "./local-worker/support.ts";
import { fixedConfigLayer } from "./support/current-instance.ts";
import { testExecution } from "./support/execution.ts";
import { testAppLayer } from "./support/github-app.ts";
import { schedulerTestLayer } from "./support/sources.ts";
import { startupChecked } from "./support/startup-checks.ts";
import { writeInstanceFiles } from "./support/instance-folder.ts";
import { sshWorker, usineYaml, withWorkers } from "./support/worker-instance.ts";

const worker = WorkerName.make("eu-1");
const MOVING_IMAGE = ContainerImage.make("ghcr.io/basaltbytes/usine-worker:desktop");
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

/** Builds the SSH composition of the current instance with `executor`, after its startup checks. */
const sshContext = Effect.fnUntraced(function* (executor: Layer.Layer<Executor>) {
  const { config } = yield* (yield* CurrentInstance).get;
  return yield* Layer.build(
    sshStepExecutorLayer(config, []).pipe(
      Layer.provide(schedulerTestLayer),
      Layer.provide(executor),
      Layer.provide(
        Layer.succeed(SshWorkers)({
          addWorker: () => Effect.void,
          removeWorker: () => Effect.void,
          imageDigests: Effect.succeed(new Map()),
        }),
      ),
      // The SSH executor provides it for Workers with a fixed machine too.
      Layer.provide(
        Layer.mock(WorkerMachines)({
          provisions: () => Effect.succeed(false),
          machines: Effect.succeed([]),
        }),
      ),
      Layer.provide(testAppLayer),
    ),
  ).pipe(Effect.flatMap(startupChecked));
});

const bounded = <A, E, R>(wait: Effect.Effect<A, E, R>) =>
  wait.pipe(Effect.timeout("20 seconds"), TestClock.withLive);

/** Reads what `status` says about whether `worker` takes Attempts. */
const stateOf = (status: WorkerStatus["Service"]) =>
  Effect.gen(function* () {
    const slots = yield* status.slots;
    const preflights = yield* status.preflights;
    return {
      capacity: slots.find((slot) => slot.worker === worker)?.capacity ?? 0,
      unavailable: yield* status.unavailable,
      prerequisites: preflights.flatMap((preflight) =>
        preflight.worker === worker
          ? Option.toArray(preflight.prerequisites).map(({ _tag }) => _tag)
          : [],
      ),
    };
  });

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

  it.live("holds an Attempt for the preflight of a save, and not for the pull after it", () =>
    withWorkers(sshWorker("eu-0", 1), (root) =>
      Effect.gen(function* () {
        const instances = yield* CurrentInstance;
        const pulling = yield* Deferred.make<void>();
        const prepared = yield* Queue.unbounded<AttemptId>();
        let saving: Effect.Effect<void> = Effect.void;
        const executor = Layer.mock(Executor)({
          kind: "ssh",
          preflight: (name, _brains, _slots, image) =>
            name !== worker
              ? Effect.succeed(fullPreflight)
              : image === "defer"
                ? Effect.suspend(() => saving).pipe(
                    Effect.as({ ...fullPreflight, unpulledImage: Option.some(MOVING_IMAGE) }),
                  )
                : Deferred.succeed(pulling, undefined).pipe(Effect.andThen(Effect.never)),
          prepare: ({ attemptId }) =>
            Queue.offer(prepared, attemptId).pipe(
              Effect.andThen(
                ExecutorOperationError.make({
                  operation: "prepare",
                  message: "The test stops at preparation",
                  cause: new Error("stop"),
                }),
              ),
            ),
        });
        const context = yield* sshContext(executor);
        const steps = Context.get(context, StepExecutor);
        const save = (slots: number) =>
          writeInstanceFiles(root, [
            ["usine.yaml", usineYaml(`${sshWorker("eu-0", 1)}${sshWorker(worker, slots)}`)],
          ]).pipe(Effect.andThen(instances.reload));
        const attempt = Effect.fnUntraced(function* (run: string) {
          const runId = RunId.make(run);
          const attemptId = AttemptId.make(`${run}/execute/1`);
          const lease = yield* steps.reserve(runId, submission(1), Option.some(worker));
          yield* steps
            .execute(testExecution({ runId, attemptId, worker, reattach: false }), sink)
            .pipe(Effect.flip);
          yield* lease.release;
        });

        yield* save(1);
        yield* Deferred.await(pulling);
        yield* attempt("run-during-pull");
        const duringPull = yield* Queue.size(prepared);
        assert.strictEqual(duringPull, 1);
        const checking = yield* Context.get(context, WorkerStatus).checking;
        assert.isTrue(checking.has(worker), "the pull still runs");

        const checked = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        saving = Deferred.succeed(checked, undefined).pipe(Effect.andThen(Deferred.await(release)));
        const second = yield* save(2).pipe(Effect.forkChild);
        yield* Deferred.await(checked);
        const waiting = yield* attempt("run-during-save").pipe(Effect.forkChild);
        yield* Effect.sleep("50 millis");
        const duringSave = yield* Queue.size(prepared);
        assert.strictEqual(duringSave, 1, "the Attempt waits for the save");
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(second);
        yield* Fiber.join(waiting);
        const afterSave = yield* Queue.size(prepared);
        assert.strictEqual(afterSave, 2);
      }).pipe(Effect.scoped, Effect.timeout("20 seconds")),
    ),
  );

  it.effect.each(["disk", "container"] as const)(
    "holds the Worker after a %s failure of an Attempt until a preflight that starts later passes",
    (capability) =>
      withWorkers(sshWorker("eu-0", 1), (root) =>
        Effect.gen(function* () {
          const instances = yield* CurrentInstance;
          const pulls = yield* Queue.unbounded<void>();
          const passes = yield* Queue.unbounded<void>();
          const message = `The machine fails its ${capability} check.`;
          const context = yield* sshContext(
            Layer.mock(Executor)({
              kind: "ssh",
              preflight: (name, _brains, _slots, image) =>
                name !== worker
                  ? Effect.succeed(fullPreflight)
                  : image === "defer"
                    ? Effect.succeed({
                        ...fullPreflight,
                        unpulledImage: Option.some(MOVING_IMAGE),
                      })
                    : // Passes even if it's stopped, as a check that is about to end does.
                      Queue.offer(pulls, undefined).pipe(
                        Effect.andThen(Queue.take(passes)),
                        Effect.as(fullPreflight),
                        Effect.uninterruptible,
                      ),
              prepare: () =>
                WorkerCapabilityError.make({
                  worker,
                  capability,
                  message,
                  cause: new Error("stop"),
                }),
            }),
          );
          // Ends a held preflight before the scheduler closes, which waits for it.
          yield* Effect.addFinalizer(() => Queue.shutdown(passes));
          const steps = Context.get(context, StepExecutor);
          const status = Context.get(context, WorkerStatus);
          const workerState = stateOf(status);
          const held = {
            capacity: 0,
            unavailable: [{ worker, message }],
            prerequisites: ["Failed" as const],
          };

          yield* writeInstanceFiles(root, [
            ["usine.yaml", usineYaml(`${sshWorker("eu-0", 1)}${sshWorker(worker, 1)}`)],
          ]);
          yield* instances.reload;
          yield* bounded(Queue.take(pulls));
          const runId = RunId.make("run-during-pull");
          const attemptId = AttemptId.make(`${runId}/execute/1`);
          const lease = yield* steps.reserve(runId, submission(1), Option.some(worker));
          const attempt = yield* steps
            .execute(testExecution({ runId, attemptId, worker, reattach: false }), sink)
            .pipe(Effect.flip, Effect.ensuring(lease.release), Effect.forkChild);
          yield* bounded(
            status.unavailable.pipe(
              Effect.repeat({ until: (unavailable) => unavailable.length > 0 }),
            ),
          );

          yield* Queue.offer(passes, undefined);
          yield* Fiber.join(attempt).pipe(bounded);
          yield* bounded(
            status.checking.pipe(Effect.repeat({ until: (checking) => !checking.has(worker) })),
          );
          const afterStalePass = yield* workerState;
          assert.deepStrictEqual(afterStalePass, held);

          yield* TestClock.adjust("1 minute");
          yield* bounded(Queue.take(pulls));
          const duringRetry = yield* workerState;
          assert.deepStrictEqual(duringRetry, held);

          yield* Queue.offer(passes, undefined);
          yield* bounded(
            status.unavailable.pipe(
              Effect.repeat({ until: (unavailable) => unavailable.length === 0 }),
            ),
          );
          const recovered = yield* workerState;
          assert.deepStrictEqual(recovered, {
            capacity: 1,
            unavailable: [],
            prerequisites: ["Passed"],
          });
        }).pipe(Effect.scoped),
      ),
  );

  it.effect.each([
    { capability: "disk", save: "more slots", saved: sshWorker(worker, 2) },
    { capability: "container", save: "more slots", saved: sshWorker(worker, 2) },
    {
      capability: "container",
      save: "another connection",
      saved: sshWorker(worker, 2, "usine@eu-2"),
    },
  ] as const)(
    "holds the Worker when an Attempt fails a $capability check during the preflight of a save with $save",
    ({ capability, saved }) =>
      withWorkers(sshWorker(worker, 1), (root) =>
        Effect.gen(function* () {
          const instances = yield* CurrentInstance;
          const preparing = yield* Deferred.make<void>();
          const failPreparation = yield* Deferred.make<void>();
          const saveChecking = yield* Deferred.make<void>();
          const passSaveCheck = yield* Deferred.make<void>();
          const freshChecking = yield* Deferred.make<void>();
          const passFreshCheck = yield* Deferred.make<void>();
          const message = `The machine fails its ${capability} check.`;
          let started = false;
          const context = yield* sshContext(
            Layer.mock(Executor)({
              kind: "ssh",
              preflight: (_name, _brains, _slots, image) =>
                image === "defer"
                  ? Deferred.succeed(saveChecking, undefined).pipe(
                      Effect.andThen(Deferred.await(passSaveCheck)),
                      Effect.as({ ...fullPreflight, unpulledImage: Option.some(MOVING_IMAGE) }),
                    )
                  : Effect.suspend(() =>
                      started
                        ? Deferred.succeed(freshChecking, undefined).pipe(
                            Effect.andThen(Deferred.await(passFreshCheck)),
                          )
                        : Effect.void,
                    ).pipe(Effect.as(fullPreflight)),
              prepare: () =>
                Deferred.succeed(preparing, undefined).pipe(
                  Effect.andThen(Deferred.await(failPreparation)),
                  Effect.andThen(
                    WorkerCapabilityError.make({
                      worker,
                      capability,
                      message,
                      cause: new Error("stop"),
                    }),
                  ),
                ),
            }),
          );
          started = true;
          const steps = Context.get(context, StepExecutor);
          const workerState = stateOf(Context.get(context, WorkerStatus));
          const held = {
            capacity: 0,
            unavailable: [{ worker, message }],
            prerequisites: ["Failed" as const],
          };

          const runId = RunId.make("run-during-save");
          const attemptId = AttemptId.make(`${runId}/execute/1`);
          const lease = yield* steps.reserve(runId, submission(1), Option.some(worker));
          const attempt = yield* steps
            .execute(testExecution({ runId, attemptId, worker, reattach: false }), sink)
            .pipe(Effect.flip, Effect.ensuring(lease.release), Effect.forkChild);
          yield* Deferred.await(preparing).pipe(bounded);

          yield* writeInstanceFiles(root, [["usine.yaml", usineYaml(saved)]]);
          const save = yield* instances.reload.pipe(Effect.forkChild);
          yield* Deferred.await(saveChecking).pipe(bounded);
          yield* Deferred.succeed(failPreparation, undefined);
          yield* Fiber.join(attempt).pipe(bounded);
          const afterFailure = yield* workerState;
          assert.deepStrictEqual(afterFailure, held);
          const next = yield* steps
            .reserve(RunId.make("run-after-save"), submission(2), Option.some(worker))
            .pipe(Effect.forkChild);

          yield* Deferred.succeed(passSaveCheck, undefined);
          yield* Fiber.join(save).pipe(bounded);
          const afterSave = yield* workerState;
          assert.deepStrictEqual(afterSave, held);

          yield* TestClock.adjust("1 minute");
          yield* Deferred.await(freshChecking).pipe(bounded);
          const duringFreshCheck = yield* workerState;
          assert.deepStrictEqual(duringFreshCheck, held);
          assert.isUndefined(next.pollUnsafe(), "the next Run waits for the fresh preflight");

          yield* Deferred.succeed(passFreshCheck, undefined);
          const granted = yield* Fiber.join(next).pipe(bounded);
          assert.strictEqual(granted.worker, worker);
          const recovered = yield* workerState;
          assert.deepStrictEqual(recovered, {
            capacity: 2,
            unavailable: [],
            prerequisites: ["Passed"],
          });
        }).pipe(Effect.scoped),
      ),
  );
});
