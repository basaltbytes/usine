// @module-tag timing
import { assert, describe, it } from "@effect/vitest";
import { UsineConfig } from "@usine/config/factory";
import { BrainSpec, Effort, Harness, ModelId } from "@usine/core/agent/brain";
import { HarnessUnavailableError } from "@usine/core/agent/capability";
import { AttemptId } from "@usine/core/attempt";
import { InfraFailure } from "@usine/core/attempt/failure";
import type { InstanceDirectory } from "@usine/core/instance";
import { ChangeBus, changeBusLayer } from "@usine/core/changes";
import { RunId } from "@usine/core/run";
import { ContainerImage, ImageDigest, MachineId, WorkerName } from "@usine/core/worker";
import { StepExecutor } from "@usine/engine/step-executor";
import {
  Executor,
  ExecutorOperationError,
  fullPreflight,
  HarnessProgress,
  MachineGrant,
  MachineHold,
  WorkerCapabilityError,
  WorkerMachines,
} from "@usine/executor";
import { SshWorkers } from "@usine/executor/ssh";
import {
  ConfigProvider,
  Context,
  Deferred,
  Effect,
  Fiber,
  Layer,
  Option,
  Queue,
  Ref,
  Scheduler,
  Schema,
} from "effect";
import { TestClock } from "effect/testing";
import { CurrentInstance } from "../src/current-instance/current-instance.ts";
import { sshStepExecutorLayer } from "../src/ssh.ts";
import { type WorkerPreflight, WorkerStatus } from "../src/worker-status.ts";
import { submission, testMachineCheck } from "./local-worker/support.ts";
import { fixedConfigLayer } from "./support/current-instance.ts";
import { testExecution } from "./support/execution.ts";
import { testAppLayer } from "./support/github-app.ts";
import { schedulerTestLayer } from "./support/sources.ts";
import { startupChecked } from "./support/startup-checks.ts";
import { writeInstanceFiles } from "./support/instance-folder.ts";
import { sshWorker, usineYaml, withWorkers } from "./support/worker-instance.ts";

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

/** Builds the SSH composition of the current instance with `executor`, after its startup checks. */
const sshContext = Effect.fnUntraced(function* (
  executor: Layer.Layer<Executor>,
  // The SSH executor provides it for Workers with a fixed machine too.
  machines: Partial<WorkerMachines["Service"]> = { provisions: () => Effect.succeed(false) },
) {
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
      Layer.provide(Layer.mock(WorkerMachines)({ machines: Effect.succeed([]), ...machines })),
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
});

const other = WorkerName.make("eu-0");
const attemptImage = ContainerImage.make("ghcr.io/example/attempt:desktop");

/** The refusal of `attemptImage` whose Codex an Attempt can't use, as the SSH executor reports it. */
const harnessRefusal = WorkerCapabilityError.make({
  worker,
  capability: "container",
  refusedImage: Option.some(attemptImage),
  message: "The image can't run codex.",
  progress: Option.some(
    HarnessProgress.make({
      passed: [],
      decisions: [],
      failed: Option.some(
        BrainSpec.make({
          harness: Harness.make("codex"),
          model: ModelId.make("gpt-5.6-sol"),
          options: { effort: Effort.make("high") },
        }),
      ),
      models: [],
    }),
  ),
  cause: HarnessUnavailableError.make({
    harness: Harness.make("codex"),
    capability: "version",
    message: "The worker has codex-cli 0.178.0.",
  }),
});
const SAVE_FINDING = "The save checked this machine.";

/**
 * Builds the scheduler with Workers whose checks and preparations the test ends. Each preparation
 * fails with `refusal`, or with a `capability` error.
 */
const heldChecks = Effect.fnUntraced(function* (
  capability: "disk" | "container",
  refusal: Option.Option<WorkerCapabilityError> = Option.none(),
) {
  const message = Option.match(refusal, {
    onNone: () => `The machine fails its ${capability} check.`,
    onSome: (error) => error.message,
  });
  const preparing = yield* Queue.unbounded<void>();
  const failPreparation = yield* Queue.unbounded<void>();
  const saveChecking = yield* Deferred.make<void>();
  const passSaveCheck = yield* Deferred.make<void>();
  /** The Worker and slots of each `pull` preflight after startup. That of `other` never ends. */
  const pulls = yield* Queue.unbounded<readonly [WorkerName, number]>();
  const passPull = yield* Queue.unbounded<void>();
  const stoppedPull = yield* Deferred.make<void>();
  let started = false;
  const context = yield* sshContext(
    Layer.mock(Executor)({
      kind: "ssh",
      preflight: (name, _brains, slots, image) => {
        if (image === "defer")
          return Deferred.succeed(saveChecking, undefined).pipe(
            Effect.andThen(Deferred.await(passSaveCheck)),
            Effect.as({ ...fullPreflight, findings: [SAVE_FINDING] }),
          );
        return started
          ? Queue.offer(pulls, [name, slots]).pipe(
              Effect.andThen(name === worker ? Queue.take(passPull) : Effect.never),
              Effect.as(fullPreflight),
              Effect.onInterrupt(() => Deferred.succeed(stoppedPull, undefined)),
            )
          : Effect.succeed(fullPreflight);
      },
      prepare: (request) =>
        Queue.offer(preparing, undefined).pipe(
          Effect.andThen(Queue.take(failPreparation)),
          Effect.andThen(
            Option.getOrElse(refusal, () =>
              WorkerCapabilityError.make({
                worker: request.worker,
                capability,
                message,
                cause: new Error("stop"),
              }),
            ),
          ),
        ),
    }),
  );
  started = true;
  const steps = Context.get(context, StepExecutor);
  const status = Context.get(context, WorkerStatus);
  /** Starts an Attempt on `on`, and returns once it prepares. `failPreparation` ends the oldest. */
  const attempt = Effect.fnUntraced(function* (run: string, on = worker) {
    const runId = RunId.make(run);
    const attemptId = AttemptId.make(`${run}/execute/1`);
    const lease = yield* steps.reserve(runId, submission(1), Option.some(on));
    const running = yield* steps
      .execute(testExecution({ runId, attemptId, worker: on, reattach: false }), sink)
      .pipe(Effect.flip, Effect.ensuring(lease.release), Effect.forkChild);
    yield* Queue.take(preparing).pipe(bounded);
    return running;
  });
  const recorded = (name: WorkerName, matches: (preflight: WorkerPreflight) => boolean) =>
    status.preflights.pipe(
      Effect.repeat({
        until: (preflights) =>
          preflights.some((preflight) => preflight.worker === name && matches(preflight)),
      }),
    );
  return {
    attempt,
    failPreparation: Queue.offer(failPreparation, undefined),
    held: { capacity: 0, unavailable: [{ worker, message }], prerequisites: ["Failed" as const] },
    nextLease: steps
      .reserve(RunId.make("run-next"), submission(9), Option.some(worker))
      .pipe(Effect.forkChild),
    passPull: Queue.offer(passPull, undefined),
    passSaveCheck: Deferred.succeed(passSaveCheck, undefined),
    pull: Queue.take(pulls).pipe(bounded),
    pulls,
    /** Completes once the last check of `worker` passed. */
    recordedPass: recorded(worker, ({ prerequisites }) =>
      Option.exists(prerequisites, ({ _tag }) => _tag === "Passed"),
    ).pipe(bounded),
    /** Completes once the check of the save is the last one of `name`. */
    recordedSave: (name: WorkerName) =>
      recorded(name, ({ findings }) => findings.includes(SAVE_FINDING)).pipe(bounded),
    saveChecking: Deferred.await(saveChecking).pipe(bounded),
    state: stateOf(status),
    status,
    stoppedPull: Deferred.await(stoppedPull).pipe(bounded),
  };
});

describe("a Worker whose check fails while an Attempt prepares, as on a new image", () => {
  const save = (root: InstanceDirectory, workers: string) =>
    writeInstanceFiles(root, [["usine.yaml", usineYaml(workers)]]).pipe(
      Effect.andThen(CurrentInstance),
      Effect.flatMap((instances) => instances.reload),
    );

  it.effect("retries an Attempt whose image lacks its harness, after a later preflight", () =>
    withWorkers(sshWorker(worker, 2), () =>
      Effect.gen(function* () {
        const checks = yield* heldChecks("container", Option.some(harnessRefusal));
        const running = yield* checks.attempt("run-refused");
        yield* checks.failPreparation;
        const failure = yield* Fiber.join(running).pipe(bounded);
        assert(Schema.is(InfraFailure)(failure), failure._tag);
        const preflights = yield* checks.status.preflights;
        const codex = preflights[0]?.harnesses.find(({ harness }) => harness === "codex");
        assert.strictEqual(codex?.check._tag, "Failed");

        const next = yield* checks.nextLease;
        yield* TestClock.adjust("1 minute");
        yield* checks.pull;
        const waiting = yield* checks.state;
        assert.deepStrictEqual(waiting, { ...checks.held, prerequisites: ["Passed"] });
        assert.isUndefined(next.pollUnsafe(), "the next Run waits for the preflight");

        yield* checks.passPull;
        const lease = yield* Fiber.join(next).pipe(bounded);
        assert.strictEqual(lease.worker, worker);
      }).pipe(Effect.scoped),
    ),
  );

  it.effect.each([
    { capability: "disk", change: "more slots", destination: "usine@eu-1", recheck: "now" },
    { capability: "container", change: "more slots", destination: "usine@eu-1", recheck: "now" },
    {
      capability: "container",
      change: "another connection",
      destination: "usine@eu-2",
      recheck: "after a minute",
    },
  ] as const)(
    "waits for a new preflight after a $capability failure during the check of a save with $change",
    ({ capability, destination, recheck }) =>
      withWorkers(`${sshWorker(other, 1)}${sshWorker(worker, 1)}`, (root) =>
        Effect.gen(function* () {
          const checks = yield* heldChecks(capability);
          const attempt = yield* checks.attempt("run-during-save");
          const saving = yield* save(
            root,
            `${sshWorker(other, 1)}${sshWorker(worker, 2, destination)}`,
          ).pipe(Effect.forkChild);
          yield* checks.saveChecking;
          yield* checks.failPreparation;
          yield* Fiber.join(attempt).pipe(bounded);
          const next = yield* checks.nextLease;

          yield* checks.passSaveCheck;
          yield* Fiber.join(saving).pipe(bounded);
          if (recheck === "after a minute") {
            const early = yield* Queue.size(checks.pulls);
            assert.strictEqual(early, 0);
            yield* TestClock.adjust("1 minute");
          }
          const pull = yield* checks.pull;
          assert.deepStrictEqual(pull, [worker, 2]);
          const duringPull = yield* checks.state;
          assert.deepStrictEqual(duringPull, checks.held);
          assert.isUndefined(next.pollUnsafe(), "the next Run waits for the new preflight");

          yield* checks.passPull;
          const lease = yield* Fiber.join(next).pipe(bounded);
          assert.strictEqual(lease.worker, worker);
          const recovered = yield* checks.state;
          assert.deepStrictEqual(recovered, {
            capacity: 2,
            unavailable: [],
            prerequisites: ["Passed"],
          });
        }).pipe(Effect.scoped),
      ),
  );

  // The save runs one operation at a time, so the failure can land between any two of them.
  it.effect.each([
    { moment: "the save records another Worker", destination: "usine@eu-1", recorded: other },
    { moment: "the save records the Worker", destination: "usine@eu-1", recorded: worker },
    { moment: "the check of a new connection ends", destination: "usine@eu-2", recorded: worker },
  ])("waits for a new preflight after a failure once $moment", ({ destination, recorded }) =>
    Effect.forEach(
      [0, 1, 2, 3, ...Array.from({ length: 15 }, (_, index) => 8 * (index + 1))],
      (turns) =>
        withWorkers(`${sshWorker(other, 1)}${sshWorker(worker, 2)}`, (root) =>
          Effect.gen(function* () {
            const checks = yield* heldChecks("container");
            const first = yield* checks.attempt("run-first");
            const second = yield* checks.attempt("run-second");
            yield* checks.failPreparation;
            yield* Fiber.join(first).pipe(bounded);
            const saving = yield* save(
              root,
              `${sshWorker(other, 2)}${sshWorker(worker, 3, destination)}`,
            ).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 1), Effect.forkChild);
            yield* checks.saveChecking;

            yield* checks.passSaveCheck;
            yield* checks.recordedSave(recorded);
            yield* Effect.replicateEffect(Effect.yieldNow, turns, { discard: true });
            yield* checks.failPreparation;
            yield* Fiber.join(second).pipe(bounded);
            assert.isUndefined(saving.pollUnsafe(), "the save still applies its results");
            yield* Fiber.join(saving).pipe(bounded);
            const next = yield* checks.nextLease;
            yield* TestClock.adjust("1 minute");
            const pull = yield* checks.pull;
            assert.deepStrictEqual(pull, [worker, 3]);
            const duringPull = yield* checks.state;
            assert.deepStrictEqual(duringPull, checks.held);
            assert.isUndefined(next.pollUnsafe(), "the next Run waits for the new preflight");

            yield* checks.passPull;
            const lease = yield* Fiber.join(next).pipe(bounded);
            assert.strictEqual(lease.worker, worker);
          }).pipe(Effect.scoped),
        ),
      { discard: true },
    ),
  );

  it.effect("takes Attempts again after a save whose check started after the failure", () =>
    withWorkers(`${sshWorker(other, 1)}${sshWorker(worker, 1)}`, (root) =>
      Effect.gen(function* () {
        const checks = yield* heldChecks("container");
        const attempt = yield* checks.attempt("run-before-save");
        yield* checks.failPreparation;
        yield* Fiber.join(attempt).pipe(bounded);

        yield* TestClock.adjust("1 minute");
        yield* checks.pull;

        yield* checks.passSaveCheck;
        yield* save(root, `${sshWorker(other, 1)}${sshWorker(worker, 2)}`);
        const saved = yield* checks.state;
        assert.deepStrictEqual(saved, { capacity: 2, unavailable: [], prerequisites: ["Passed"] });
        // Its late failure would block the Worker again.
        yield* checks.stoppedPull;
      }).pipe(Effect.scoped),
    ),
  );

  it.effect(
    "keeps the result of a save's check if the Worker recovered before the save applies",
    () =>
      withWorkers(`${sshWorker(other, 1)}${sshWorker(worker, 1)}`, (root) =>
        Effect.gen(function* () {
          const checks = yield* heldChecks("container");
          const attempts = [
            yield* checks.attempt("run-during-save"),
            yield* checks.attempt("run-on-other", other),
          ];
          const saving = yield* save(root, `${sshWorker(other, 1)}${sshWorker(worker, 2)}`).pipe(
            Effect.forkChild,
          );
          yield* checks.saveChecking;
          yield* checks.failPreparation;
          yield* checks.failPreparation;
          yield* bounded(Effect.forEach(attempts, Fiber.join));
          yield* TestClock.adjust("1 minute");
          yield* checks.pull;
          yield* checks.pull;
          yield* checks.passPull;
          yield* checks.recordedPass;

          yield* checks.passSaveCheck;
          yield* Fiber.join(saving).pipe(bounded);
          const unavailable = yield* checks.status.unavailable;
          assert.deepStrictEqual(
            unavailable.map((failure) => failure.worker),
            [other],
          );
          const preflights = yield* checks.status.preflights;
          assert.deepStrictEqual(
            preflights.find((preflight) => preflight.worker === worker)?.findings,
            [SAVE_FINDING],
          );
        }).pipe(Effect.scoped),
      ),
  );
});

const provisionedWorker = `  - name: ${worker}
    kind: ssh
    max_concurrent_attempts: 2
    root: /srv/usine
    provisioner:
      provider: hetzner
      token_env: TOKEN
      server_type: cx33
      location: nbg1
      image: image
      ssh_key: key
`;

describe("a provisioned Worker whose new machine refuses the image", () => {
  const message = "The image runs as another user.";
  const refusal = WorkerCapabilityError.make({
    worker,
    capability: "container",
    refusedImage: Option.some(attemptImage),
    message,
    cause: new Error("user IDs 1000 and 2001"),
  });

  /**
   * Builds the scheduler with a Worker whose machine creations and later preflights the test ends.
   * Each preparation on a created machine fails with `preparation`.
   */
  const heldCreations = Effect.fnUntraced(function* (
    preparation: ExecutorOperationError | WorkerCapabilityError = ExecutorOperationError.make({
      operation: "prepare",
      message: "The test stops at preparation",
      cause: new Error("stop"),
    }),
  ) {
    const creations = yield* Queue.unbounded<Deferred.Deferred<void, WorkerCapabilityError>>();
    const preflights = yield* Queue.unbounded<Deferred.Deferred<void>>();
    let started = false;
    const context = yield* sshContext(
      Layer.mock(Executor)({
        kind: "ssh",
        preflight: () =>
          Effect.gen(function* () {
            if (!started) return fullPreflight;
            const passed = yield* Deferred.make<void>();
            yield* Queue.offer(preflights, passed);
            yield* Deferred.await(passed);
            return fullPreflight;
          }),
        prepare: () => Effect.fail(preparation),
      }),
      {
        provisions: () => Effect.succeed(true),
        release: () => Effect.void,
        create: (_worker, run) =>
          Effect.gen(function* () {
            const created = yield* Deferred.make<void, WorkerCapabilityError>();
            yield* Queue.offer(creations, created);
            yield* Deferred.await(created);
            return MachineGrant.make({
              hold: MachineHold.make(run.id),
              id: MachineId.make("101"),
              worker,
              provider: "hetzner",
              checked: Option.some(testMachineCheck),
            });
          }),
      },
    ).pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({ TOKEN: "hcloud-token-for-tests" }),
      ),
    );
    started = true;
    const steps = Context.get(context, StepExecutor);
    const status = Context.get(context, WorkerStatus);
    const reserve = (run: string) =>
      steps.reserve(RunId.make(run), submission(1), Option.none()).pipe(Effect.forkChild);
    /** Starts an Attempt, and returns it with its machine creation, which waits for the test. */
    const attempt = Effect.fnUntraced(function* (run: string) {
      const lease = yield* reserve(run).pipe(Effect.flatMap(Fiber.join), bounded);
      const execution = testExecution({
        runId: RunId.make(run),
        attemptId: AttemptId.make(`${run}/execute/1`),
        worker,
        reattach: false,
      });
      const running = yield* steps
        .execute(execution, sink)
        .pipe(Effect.flip, Effect.ensuring(lease.release), Effect.forkChild);
      return { running, creation: yield* Queue.take(creations).pipe(bounded) };
    });
    return {
      attempt,
      creations,
      held: { capacity: 0, unavailable: [{ worker, message }], prerequisites: ["Failed" as const] },
      preflight: Queue.take(preflights).pipe(bounded),
      reserve,
      state: stateOf(status),
      status,
    };
  });

  it.effect.each([
    {
      moment: "at its creation",
      error: refusal,
      end: (creation: Deferred.Deferred<void, WorkerCapabilityError>) =>
        Deferred.fail(creation, refusal),
      prerequisites: ["Failed"],
    },
    {
      moment: "once the Attempt checks its harness",
      error: harnessRefusal,
      end: (creation: Deferred.Deferred<void, WorkerCapabilityError>) =>
        Deferred.succeed(creation, undefined),
      // The page of the Worker shows the failure on the harness.
      prerequisites: ["Passed"],
    },
  ] as const)(
    "fails the Attempt $moment for a retry, and gives no lease before a later preflight",
    (at) =>
      withWorkers(provisionedWorker, () =>
        Effect.gen(function* () {
          const machines = yield* heldCreations(at.error);
          const { running, creation } = yield* machines.attempt("run-refused");
          yield* at.end(creation);
          const failure = yield* Fiber.join(running).pipe(bounded);
          assert(Schema.is(InfraFailure)(failure), failure._tag);
          assert.strictEqual(failure.message, at.error.message);

          const next = yield* machines.reserve("run-next");
          // Longer than the first pause after a failed creation.
          yield* TestClock.adjust("45 seconds");
          const waiting = yield* machines.state;
          assert.deepStrictEqual(waiting, {
            capacity: 0,
            unavailable: [{ worker, message: at.error.message }],
            prerequisites: [...at.prerequisites],
          });
          assert.isUndefined(next.pollUnsafe(), "the next Run waits for a preflight");
          const creations = yield* Queue.size(machines.creations);
          assert.strictEqual(creations, 0);
          const pauses = yield* machines.status.provisioning;
          assert.deepStrictEqual(pauses, []);

          yield* TestClock.adjust("15 seconds");
          const preflight = yield* machines.preflight;
          assert.isUndefined(next.pollUnsafe(), "the preflight still runs");
          yield* Deferred.succeed(preflight, undefined);
          const lease = yield* Fiber.join(next).pipe(bounded);
          assert.strictEqual(lease.worker, worker);
        }).pipe(Effect.scoped),
      ),
  );

  it.effect("stays failed when a machine that it created before the refusal passes its check", () =>
    withWorkers(provisionedWorker, () =>
      Effect.gen(function* () {
        const machines = yield* heldCreations();
        const earlier = yield* machines.attempt("run-earlier");
        const refused = yield* machines.attempt("run-refused");
        yield* Deferred.fail(refused.creation, refusal);
        yield* Fiber.join(refused.running).pipe(bounded);

        yield* Deferred.succeed(earlier.creation, undefined);
        yield* Fiber.join(earlier.running).pipe(bounded);
        const state = yield* machines.state;
        assert.deepStrictEqual(state, machines.held);
      }).pipe(Effect.scoped),
    ),
  );
});
