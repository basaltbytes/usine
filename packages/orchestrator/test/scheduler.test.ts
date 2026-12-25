// @module-tag timing
import { itemProjectionReaderLayer } from "./support/polling.ts";
import { PluginName } from "@usine/core/plugin";
import { Harness, ModelId } from "@usine/core/agent/brain";
import { InstanceScope } from "@usine/core/access";
import { ChangeBus, changeBusLayer, type ScopedChange } from "@usine/core/changes";
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { UsineConfig } from "@usine/config/factory";
import type { Agent } from "@usine/core/agent";
import { HarnessUnavailableError } from "@usine/core/agent/capability";
import { Attempt, AttemptId, AttemptNumber, AttemptTask } from "@usine/core/attempt";
import { DedupKey, Event, EventId } from "@usine/core/event";
import { InstanceDirectory } from "@usine/core/instance";
import { rawItemRef, ItemKey } from "@usine/core/item";
import { LoopName } from "@usine/core/loop";
import { RepositoryName, RepositoryRevision } from "@usine/core/repository";
import { Run, RunId } from "@usine/core/run";
import * as RunState from "@usine/core/run/state";
import { Step, StepName } from "@usine/core/step";
import {
  ContainerImage,
  GatewayCredentialHolder,
  SshDestination,
  type WorkerKind,
  WorkerCredentialHolder,
  WorkerName,
} from "@usine/core/worker";
import { CredentialHolders, Submission } from "@usine/engine/engine";
import { StepExecution, StepExecutor } from "@usine/engine/step-executor";
import {
  Executor,
  ExecutorOperationError,
  WorkerCapabilityError,
  fullPreflight,
  type PreflightImage,
} from "@usine/executor";
import { type SshWorkerAddress, SshWorkers } from "@usine/executor/ssh";
import {
  ConfigProvider,
  Context,
  DateTime,
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Logger,
  Option,
  Path,
  Queue,
  Redacted,
  Ref,
  Schema,
  Scope,
  Stream,
  SubscriptionRef,
} from "effect";
import { TestClock } from "effect/testing";
import { TriggerSources } from "../src/plugins/supervisor.ts";
import { CurrentInstance } from "../src/current-instance/current-instance.ts";
import { reloadRefusal } from "../src/operator/http.ts";
import { ReloadPreflightRefusal } from "@usine/api/errors";
import { stepExecutorLayer } from "../src/scheduler/scheduler.ts";
import { CloudflareWorkers, type CloudflareWorkerAddress } from "@usine/executor/cloudflare";
import { cloudflareStepExecutorLayer } from "../src/cloudflare.ts";
import { sshStepExecutorLayer } from "../src/ssh.ts";
import { type WorkerPreflight, WorkerStatus } from "../src/worker-status.ts";
import { fixedConfigLayer } from "./support/current-instance.ts";
import { testAppLayer, testWriterAccount } from "./support/github-app.ts";
import { reloadableInstanceLayer, writeInstanceFiles } from "./support/instance-folder.ts";
import { attachedSourcesLayer, schedulerTestLayer } from "./support/sources.ts";
import { celWithStreams } from "./support/streams.ts";
import { RunningSources } from "../src/plugins/supervisor.ts";
import { gitHubPlugin } from "@usine/plugin-github";
import { AppSlug, GitHubApiError } from "@usine/github/github-app";
import { AppWriter, GitHubIdentity } from "@usine/github/identity";
import { payloadLabels as gitHubLabels } from "@usine/github/items";
import { gitHubSourceStreams } from "@usine/plugin-github";
import { schedulePlugin } from "@usine/plugin-schedule";
import type { TriggerSource } from "@usine/plugin/source";

const unused = () => Effect.die("unused");

describe("Worker scheduler startup", () => {
  it.effect("releases a canceled manual preflight reservation so a queued attempt can start", () =>
    withWorkers(localWorkers([["local", 1]]), () =>
      Effect.gen(function* () {
        const bus = yield* ChangeBus;
        const entered = yield* Deferred.make<void>();
        let initial = true;
        const config = yield* Schema.decodeEffect(UsineConfig)({
          version: 1,
          repos: [],
          workers: [{ name: "local", kind: "local" }],
        });
        const worker = WorkerName.make("local");
        const executor = Layer.mock(Executor)({
          kind: "local",
          preflight: () =>
            Effect.gen(function* () {
              if (initial) {
                initial = false;
                return fullPreflight;
              }
              yield* Deferred.succeed(entered, undefined);
              return yield* Effect.never;
            }),
        });
        const context = yield* Layer.build(
          stepExecutorLayer(config, []).pipe(
            Layer.provide(schedulerTestLayer),
            Layer.provide(executor),
            Layer.provide(fixedConfigLayer(config)),
            Layer.provide(testAppLayer),
          ),
        );
        const startupJournal = yield* bus.open;
        assert.strictEqual(startupJournal.history.length, 2);
        assert(
          startupJournal.history.every(
            ({ changes }) =>
              changes.length === 1 &&
              changes[0]?.target.kind === "worker" &&
              changes[0]?.target.id === worker,
          ),
        );
        const status = Context.get(context, WorkerStatus);
        const steps = Context.get(context, StepExecutor);
        const check = yield* status.runPreflight(worker).pipe(Effect.forkChild);
        yield* Deferred.await(entered);
        const agent = yield* developer;
        const waiting = yield* steps
          .reserve(runOf(1), submission(agent, 1), Option.some(worker))
          .pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        assert.isUndefined(waiting.pollUnsafe());

        assert.strictEqual((yield* status.checking).has(worker), true);
        yield* Fiber.interrupt(check);
        const lease = yield* Fiber.join(waiting);
        assert.strictEqual(lease.worker, worker);

        assert.strictEqual((yield* status.checking).size, 0);

        assert.strictEqual(
          (yield* Effect.flip(status.runPreflight(worker))).reason,
          "attempt-running",
        );
        const beforeRelease = (yield* bus.open).revision;
        yield* lease.release;
        const afterRelease = yield* bus.open;
        assert.strictEqual(afterRelease.revision, beforeRelease + 1);
        assert.deepStrictEqual(afterRelease.history.at(-1)?.changes, [
          { audience: InstanceScope.make(), target: { kind: "worker", id: worker } },
        ]);
      }).pipe(Effect.scoped, Effect.provide(changeBusLayer)),
    ),
  );

  it.effect("fails startup with the worker message when every worker fails preflight", () =>
    Effect.gen(function* () {
      const executor = Layer.succeed(Executor)({
        kind: "local",
        recover: unused,
        isLive: unused,
        outcome: unused,
        preflight: () =>
          Effect.fail(
            ExecutorOperationError.make({
              operation: "preflight",
              message: "The harness probe timed out",
              cause: new Error("timeout"),
            }),
          ),
        prepare: unused,
        cancel: unused,
        intervene: unused,
        sweep: Effect.void,
      });
      const config = yield* Schema.decodeEffect(UsineConfig)({
        version: 1,
        repos: [],
        workers: [
          { name: "local", kind: "local" },
          { name: "spare", kind: "local" },
        ],
      });
      const failure = yield* Layer.build(
        stepExecutorLayer(config, []).pipe(
          Layer.provide(schedulerTestLayer),
          Layer.provide(executor),
          Layer.provide(fixedConfigLayer(config)),
          Layer.provide(testAppLayer),
        ),
      ).pipe(Effect.flip, Effect.scoped);
      assert(failure._tag === "ExecutorOperationError", failure._tag);
      assert.strictEqual(failure.operation, "preflight");
      assert.strictEqual(failure.message, 'worker "local": The harness probe timed out');
    }),
  );

  it.effect(
    "schedules on a healthy worker while a failed worker waits, then recovers on its second preflight",
    () =>
      withWorkers(
        localWorkers([
          ["local", 1],
          ["spare", 1],
        ]),
        () =>
          Effect.gen(function* () {
            const failing = ["local"];
            const calls: Array<string> = [];
            const images: Array<PreflightImage | undefined> = [];
            const context = yield* schedulerContext(calls, { failing, images });
            const steps = Context.get(context, StepExecutor);
            const status = Context.get(context, WorkerStatus);
            const agent = yield* developer;

            assert.deepStrictEqual(
              (yield* status.slots).map(({ worker, capacity }) => [worker, capacity]),
              [
                ["local", 0],
                ["spare", 1],
              ],
            );
            const healthy = yield* steps.reserve(runOf(1), submission(agent, 1), Option.none());
            assert.strictEqual(healthy.worker, "spare");
            const waiting = yield* steps
              .reserve(runOf(2), submission(agent, 2), Option.some(WorkerName.make("local")))
              .pipe(Effect.forkChild);
            failing.length = 0;
            yield* TestClock.adjust("59 seconds");
            assert.isUndefined(waiting.pollUnsafe());
            assert.lengthOf(calls, 2);
            yield* TestClock.adjust("1 second");
            const recovered = yield* Fiber.join(waiting);
            assert.strictEqual(recovered.worker, "local");
            assert.lengthOf(calls, 3);
            assert.deepStrictEqual(images, ["pull", "pull", "pull"], "a retry pulls the image");
            const checks = yield* status.preflights;
            assert.strictEqual(
              Option.getOrNull(
                checks.find(({ worker }) => worker === "local")?.prerequisites ?? Option.none(),
              )?._tag,
              "Passed",
            );
            yield* recovered.release;
            yield* healthy.release;
          }).pipe(Effect.scoped),
      ),
  );

  it.effect(
    "waits for a save's worker preflight before a passing retry restores scheduling",
    () => {
      const configuration = (slots: number): LocalWorkers => [
        ["local", slots],
        ["spare", 1],
      ];
      return withWorkers(localWorkers(configuration(1)), (root) =>
        Effect.gen(function* () {
          const instances = yield* CurrentInstance;
          const entered = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const failing = ["spare"];
          const context = yield* schedulerContext([], {
            failing,
            deferring: Deferred.succeed(entered, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
            ),
          });
          const status = Context.get(context, WorkerStatus);
          failing.length = 0;
          yield* writeLocalWorkers(root, configuration(2));
          const saving = yield* Effect.forkChild(instances.reload);
          yield* Deferred.await(entered);

          yield* TestClock.adjust("1 minute");
          const retry = (yield* status.preflights).find(({ worker }) => worker === spare);
          assert(retry !== undefined && Option.isSome(retry.prerequisites));
          assert.strictEqual(retry.prerequisites.value._tag, "Passed");
          assert.deepStrictEqual(
            (yield* status.unavailable).map(({ worker }) => worker),
            [spare],
          );

          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(saving);
          const unavailable = yield* status.unavailable;
          assert.deepStrictEqual(unavailable, []);
        }).pipe(Effect.scoped),
      );
    },
  );

  it.effect(
    "keeps failed workers disabled across unrelated reloads and backs off until a changed worker passes",
    () =>
      withWorkers(
        localWorkers([
          ["local", 1],
          ["spare", 1],
        ]),
        (root) =>
          Effect.gen(function* () {
            const failing = ["local"];
            const calls: Array<string> = [];
            const context = yield* schedulerContext(calls, { failing });
            const status = Context.get(context, WorkerStatus);
            const instances = yield* CurrentInstance;
            yield* instances.reload;

            assert.strictEqual(
              (yield* status.slots).find(({ worker }) => worker === "local")?.capacity,
              0,
            );
            for (const minutes of [1, 2, 5, 10, 10]) {
              const before = calls.length;
              yield* TestClock.adjust(`${minutes * 60 - 1} seconds`);
              assert.lengthOf(calls, before);
              yield* TestClock.adjust("1 second");
              assert.lengthOf(calls, before + 1);
            }
            yield* writeLocalWorkers(root, [
              ["local", 2],
              ["spare", 1],
            ]);
            const refused = yield* instances.reload.pipe(Effect.flip);
            assert.strictEqual(refused._tag, "ReloadPreflightError");

            assert.strictEqual(
              (yield* status.slots).find(({ worker }) => worker === "local")?.capacity,
              0,
            );
            failing.length = 0;
            yield* instances.reload;

            assert.strictEqual(
              (yield* status.slots).find(({ worker }) => worker === "local")?.capacity,
              2,
            );
            const recoveredCalls = calls.length;
            yield* TestClock.adjust("10 minutes");
            assert.lengthOf(calls, recoveredCalls);
          }).pipe(Effect.scoped),
      ),
  );

  it.effect(
    "keeps a worker unavailable when its check passes but another worker refuses the revision",
    () =>
      withWorkers(
        localWorkers([
          ["local", 1],
          ["spare", 1],
        ]),
        (root) =>
          Effect.gen(function* () {
            const failing = ["local"];
            const context = yield* schedulerContext([], { failing });
            const status = Context.get(context, WorkerStatus);
            failing.splice(0, 1, "spare");
            yield* writeLocalWorkers(root, [
              ["local", 2],
              ["spare", 2],
            ]);

            const refused = yield* (yield* CurrentInstance).reload.pipe(Effect.flip);
            assert.strictEqual(refused._tag, "ReloadPreflightError");

            assert.deepStrictEqual(
              (yield* status.unavailable).map(({ worker }) => worker),
              ["local"],
            );

            assert.strictEqual(
              (yield* status.slots).find(({ worker }) => worker === "local")?.capacity,
              0,
            );
            yield* TestClock.adjust("1 minute");
            const currentUnavailable = yield* status.unavailable;
            assert.deepStrictEqual(currentUnavailable, []);

            assert.strictEqual(
              (yield* status.slots).find(({ worker }) => worker === "local")?.capacity,
              1,
            );
          }).pipe(Effect.scoped),
      ),
  );

  it.effect("stops preflight retries when a revision removes the failed worker", () =>
    withWorkers(
      localWorkers([
        ["local", 1],
        ["spare", 1],
      ]),
      (root) =>
        Effect.gen(function* () {
          const calls: Array<string> = [];
          const context = yield* schedulerContext(calls, { failing: ["local"] });
          yield* writeLocalWorkers(root, [["spare", 1]]);
          yield* (yield* CurrentInstance).reload;
          yield* TestClock.adjust("20 minutes");
          assert.lengthOf(calls, 2);

          assert.deepStrictEqual(
            (yield* Context.get(context, WorkerStatus).slots).map(({ worker }) => worker),
            ["spare"],
          );
        }).pipe(Effect.scoped),
    ),
  );
});

type LocalWorkers = ReadonlyArray<readonly [name: string, slots: number]>;

const localWorkers = (workers: LocalWorkers) =>
  workers
    .map(
      ([name, max]) => `  - name: ${name}
    kind: local
    max_concurrent_attempts: ${max}
`,
    )
    .join("");

const writeLocalWorkers = (root: InstanceDirectory, workers: LocalWorkers) =>
  writeInstanceFiles(root, [["usine.yaml", usineYaml(localWorkers(workers))]]);

const pausedWorker = (name: string, max: number) => `  - name: ${name}
    kind: local
    max_concurrent_attempts: ${max}
    paused: true
`;

const sshWorker = (name: string, max: number, destination = `usine@${name}`) => `  - name: ${name}
    kind: ssh
    max_concurrent_attempts: ${max}
    destination: ${destination}
    root: /srv/usine
`;

const usineYaml = (workers: string) => `version: 1
repos:
  - name: basaltbytes/usine
workers:
${workers}`;

const instanceFiles = (workers: string) =>
  [
    ["usine.yaml", usineYaml(workers)],
    [
      "agents/developer.md",
      `---
harness: codex
model: gpt-5.6-sol
effort: high
---
Implement the issue.
`,
    ],
    [
      "loops/start-dev.md",
      `---
trigger:
  on: github.issue
  if: item.labels.nodes.exists(label, label.name == "ready")
agent: developer
step: implement
---
Implement issue #{{ item.number }}.
`,
    ],
  ] as const;

/** Runs `test` against a reloadable instance in a new folder with `files`. */
const withInstance = <A, E>(
  files: ReadonlyArray<readonly [string, string]>,
  test: (
    root: InstanceDirectory,
  ) => Effect.Effect<A, E, CurrentInstance | FileSystem.FileSystem | Path.Path>,
) =>
  Effect.gen(function* () {
    const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
      prefix: "usine-workers-",
    });
    const root = InstanceDirectory.make(directory);
    yield* writeInstanceFiles(root, files);
    return yield* test(root).pipe(Effect.provide(reloadableInstanceLayer(root)));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

/**
 * Runs `test` against a reloadable instance in a new folder whose `usine.yaml` declares `workers`.
 */
const withWorkers = <A, E>(
  workers: string,
  test: (
    root: InstanceDirectory,
  ) => Effect.Effect<A, E, CurrentInstance | FileSystem.FileSystem | Path.Path>,
) => withInstance(instanceFiles(workers), test);

/** Builds the scheduler on the current instance with a `recordingExecutor`. */
const schedulerContext = (
  preflighted: Array<string>,
  options: Parameters<typeof recordingExecutor>[1] = {},
) =>
  Effect.gen(function* () {
    const { config, agents } = yield* (yield* CurrentInstance).get;
    return yield* Layer.build(
      stepExecutorLayer(
        config,
        agents.map(({ agent }) => agent.brain),
      ).pipe(
        Layer.provide(schedulerTestLayer),
        Layer.provide(recordingExecutor(preflighted, options)),
        Layer.provide(testAppLayer),
      ),
    );
  });

/** Starts the scheduler on the current instance with a `recordingExecutor`. */
const startScheduler = (...args: Parameters<typeof schedulerContext>) =>
  Effect.map(schedulerContext(...args), (context) => Context.get(context, StepExecutor));

/**
 * Returns an executor of `kind` whose preflight records `worker xN: model` for each check, and
 * its image mode in `images` if given, and fails for the Workers in `failing`. A `defer`
 * preflight runs `deferring` first and reports `MISSING_IMAGE` for a Worker in `missingImage`.
 * A `pull` preflight of such a Worker runs `pulling` first. With `prepareFailure`,
 * preparation fails with that error.
 */
const recordingExecutor = (
  preflighted: Array<string>,
  options: {
    readonly kind?: WorkerKind;
    readonly failing?: ReadonlyArray<string>;
    readonly prepareFailure?: WorkerCapabilityError;
    readonly images?: Array<PreflightImage | undefined>;
    readonly missingImage?: ReadonlyArray<string>;
    readonly deferring?: Effect.Effect<void>;
    readonly pulling?: Effect.Effect<void>;
  },
) =>
  Layer.succeed(Executor)({
    kind: options.kind ?? "local",
    recover: unused,
    isLive: unused,
    outcome: unused,
    prepare: () =>
      options.prepareFailure !== undefined ? Effect.fail(options.prepareFailure) : unused(),
    cancel: unused,
    intervene: unused,
    sweep: Effect.void,
    preflight: (worker, brains, maxConcurrentAttempts, image) =>
      Effect.gen(function* () {
        preflighted.push(
          `${worker} x${maxConcurrentAttempts}: ${brains.map(({ model }) => model).join(",")}`,
        );
        options.images?.push(image);
        const missing = options.missingImage?.includes(worker) === true;
        if (image === "defer") yield* options.deferring ?? Effect.void;
        if (missing && image === "pull") yield* options.pulling ?? Effect.void;
        if (options.failing?.includes(worker) === true)
          return yield* WorkerCapabilityError.make({
            worker,
            capability: "memory",
            message: "The machine has 2 GiB of memory, less than 1.5 GiB per Attempt.",
            cause: "MemTotal: 2097152 kB",
          });
        return missing && image === "defer"
          ? {
              ...fullPreflight,
              deferred: Option.some("Checked by the preflight that pulls the attempt image."),
              missingImage: Option.some(MISSING_IMAGE),
            }
          : fullPreflight;
      }),
  });

const MISSING_IMAGE = ContainerImage.make("ghcr.io/basaltbytes/usine-worker:next");

const runOf = (second: number) => RunId.make(`run-${second}`);

/**
 * Returns the Submission of a Run of `loop` whose Event arrived at second `second` with an Item
 * that has `labels`. Without `labels`, the payload is empty.
 */
const submission = (
  agent: Agent,
  second: number,
  loop = "start-dev",
  labels?: ReadonlyArray<string>,
) =>
  Submission.make({
    source: Option.some(PluginName.make("github")),
    event: Event.make({
      id: EventId.make(`event-${second}`),
      dedupKey: DedupKey.make(`dedup-${second}`),
      payload:
        labels === undefined
          ? {}
          : { labels: { totalCount: labels.length, nodes: labels.map((name) => ({ name })) } },
      receivedAt: DateTime.makeUnsafe(`2026-10-19T08:00:${String(second).padStart(2, "0")}Z`),
    }),
    itemKey: ItemKey.make(`basaltbytes/usine#${second}`),
    loop: LoopName.make(loop),
    step: StepName.make("implement"),
    approval: "none",
    repository: RepositoryName.make("basaltbytes/usine"),
    revision: RepositoryRevision.make("HEAD"),
    task: AttemptTask.make(`Implement issue ${second}.`),
    agent,
  });

/** Returns the first Attempt of a Run of `selected` on the `local` Worker. */
const executionOf = (selected: Submission, second: number) => {
  const runId = runOf(second);
  return StepExecution.make({
    requiresCi: false,
    attempt: Attempt.make({
      task: selected.task,
      agent: selected.agent.name,
      operatorIntervened: false,
      id: AttemptId.make(`${runId}/implement/1`),
      runId,
      stepName: selected.step,
      worker: local,
      number: AttemptNumber.make(1),
      brain: selected.agent.brain,
      parentModel: Option.none(),
      startedAt: selected.event.receivedAt,
      outcome: Option.none(),
      endedAt: Option.none(),
      salvage: Option.none(),
    }),
    event: selected.event,
    run: Run.make({
      id: runId,
      eventId: selected.event.id,
      loop: selected.loop,
      state: RunState.start(RunState.Pending.make()),
      openedAt: selected.event.receivedAt,
    }),
    step: Step.make({ runId, name: selected.step, result: Option.none() }),
    repository: selected.repository,
    revision: selected.revision,
    task: selected.task,
    agent: selected.agent,
    permissions: selected.permissions,
    resume: Option.none(),
    reattach: false,
  });
};

const executionSink = {
  append: () => Effect.void,
  salvage: () => Effect.void,
  comments: () => Effect.void,
  outOfMemory: () => Effect.void,
  transcript: Effect.succeed([]),
  windows: Effect.die("no windows"),
  checkoutAcquired: Effect.void,
};

const developer = Effect.gen(function* () {
  const { agents } = yield* (yield* CurrentInstance).get;
  const [first] = agents;
  assert(first !== undefined, "the instance has an Agent");
  return first.agent;
});

/** Asserts that `fiber` is still waiting after the dispatcher had 50 ms to assign a free slot. */
const assertWaiting = <A, E>(fiber: Fiber.Fiber<A, E>, why: string) =>
  Effect.sleep("50 millis").pipe(
    Effect.andThen(Effect.sync(() => assert.isUndefined(fiber.pollUnsafe(), why))),
  );

const leaseOf = <A, E>(fiber: Fiber.Fiber<A, E>) =>
  Fiber.join(fiber).pipe(Effect.timeout("5 seconds"));

const logsIn = (lines: Array<ReadonlyArray<unknown>>) =>
  Logger.make<unknown, void>(({ message }) => {
    lines.push(Array.isArray(message) ? message : [message]);
  });

const logged = (lines: ReadonlyArray<ReadonlyArray<unknown>>, message: string) =>
  lines.filter(([first]) => first === message).map(([, fields]) => fields);

/** The GitHub source with only its `labels` handler, which a Run's position reads. */
const gitHubLabelsSource: TriggerSource = {
  streams: gitHubSourceStreams,
  describe: (key, stream) => rawItemRef(key, undefined, stream),
  run: () => Effect.never,
  current: Option.some(() => Effect.die("unused")),
  labels: Option.some(gitHubLabels),
  approval: Option.none(),
  refresh: () => Effect.void,
  delivered: Option.none(),
};

const local = WorkerName.make("local");
const spare = WorkerName.make("spare");

describe("Worker scheduler with a paused Worker", () => {
  it.live("leases its slot only to a Run that reattaches an Attempt there", () =>
    withWorkers(pausedWorker("local", 1) + localWorkers([["spare", 1]]), () =>
      Effect.gen(function* () {
        const scheduler = yield* startScheduler([]);
        const agent = yield* developer;
        const first = yield* scheduler.reserve(runOf(1), submission(agent, 1), Option.none());
        assert.strictEqual(first.worker, spare);
        const reattached = yield* scheduler.reserve(
          runOf(2),
          submission(agent, 2),
          Option.some(local),
        );
        assert.strictEqual(reattached.worker, local);
        const waiting = yield* Effect.forkChild(
          scheduler.reserve(runOf(3), submission(agent, 3), Option.none()),
        );
        yield* assertWaiting(waiting, "spare is full and local is paused");
        yield* reattached.release;
        yield* assertWaiting(waiting, "local has a free slot but is paused");
        yield* first.release;

        assert.strictEqual((yield* leaseOf(waiting)).worker, spare);
      }).pipe(Effect.scoped),
    ),
  );
});

describe("Worker scheduler reservations that name a Worker", () => {
  it.live("lease from that Worker only, without holding up the Runs behind them", () =>
    withWorkers(
      localWorkers([
        ["local", 1],
        ["spare", 1],
      ]),
      () =>
        Effect.gen(function* () {
          const context = yield* schedulerContext([]);
          const scheduler = Context.get(context, StepExecutor);
          const status = Context.get(context, WorkerStatus);
          const agent = yield* developer;
          const onLocal = yield* scheduler.reserve(runOf(1), submission(agent, 1), Option.none());
          assert.strictEqual(onLocal.worker, local);
          const reattaching = yield* Effect.forkChild(
            scheduler.reserve(runOf(2), submission(agent, 2), Option.some(local)),
          );
          yield* assertWaiting(reattaching, "local's only slot is leased; spare's stays free");
          const behind = yield* scheduler.reserve(runOf(3), submission(agent, 3), Option.none());
          assert.strictEqual(behind.worker, spare);
          const waiting = yield* Effect.forkChild(
            scheduler.reserve(runOf(4), submission(agent, 4), Option.none()),
          );
          yield* assertWaiting(waiting, "both slots are leased");

          assert.deepStrictEqual(
            (yield* status.queue).map(({ runId, ahead }) => [runId, ahead]),
            [
              [runOf(2), 0],
              [runOf(4), 0],
            ],
            "the reattached Attempt's Run waits for local only, so spare's next slot goes to run 4",
          );
          yield* onLocal.release;

          assert.strictEqual((yield* leaseOf(reattaching)).worker, local);
          yield* behind.release;

          assert.strictEqual((yield* leaseOf(waiting)).worker, spare);
        }).pipe(Effect.scoped),
    ),
  );

  it.live("warn when usine.yaml does not declare the Worker, and leave the queue on cancel", () =>
    withWorkers(localWorkers([["local", 1]]), () =>
      Effect.gen(function* () {
        const lines: Array<ReadonlyArray<unknown>> = [];
        const scheduler = yield* startScheduler([]);
        const agent = yield* developer;
        yield* scheduler.reserve(runOf(1), submission(agent, 1), Option.none());
        const gone = WorkerName.make("gone");
        const reattaching = yield* Effect.forkChild(
          scheduler
            .reserve(runOf(2), submission(agent, 2), Option.some(gone))
            .pipe(Effect.withLogger(logsIn(lines))),
        );
        yield* assertWaiting(reattaching, "no slot of an undeclared Worker ever frees");
        assert.deepStrictEqual(
          logged(
            lines,
            "Run waits for a slot on the Worker its reattached Attempt runs on, which is unavailable or no longer declared; it waits until preflight passes, a reload declares that Worker again, or the Run is canceled",
          ),
          [
            {
              runId: runOf(2),
              loop: "start-dev",
              itemKey: "basaltbytes/usine#2",
              priority: 0,
              positionSource: "none",
              queued: 1,
              ahead: 0,
              worker: gone,
            },
          ],
        );
        yield* Fiber.interrupt(reattaching);
        const waiting = yield* Effect.forkChild(
          scheduler
            .reserve(runOf(3), submission(agent, 3), Option.none())
            .pipe(Effect.withLogger(logsIn(lines))),
        );
        yield* assertWaiting(waiting, "the only slot is leased");
        assert.deepStrictEqual(logged(lines, "Run waits for a worker slot"), [
          {
            runId: runOf(3),
            loop: "start-dev",
            itemKey: "basaltbytes/usine#3",
            priority: 0,
            positionSource: "none",
            queued: 1,
            ahead: 0,
          },
        ]);
      }).pipe(Effect.scoped),
    ),
  );
});

const loopFile = (stream: "issue" | "pr", label: string, extra = "") => `---
trigger:
  on: ${stream}
  if: item.labels.nodes.exists(label, label.name == "${label}")
agent: developer
${extra}---
Work on #{{ item.number }}.
`;

/** An instance with a label pipeline on two slots of one Worker. */
const pipelineFiles = [
  [
    "usine.yaml",
    `version: 1
repos:
  - name: basaltbytes/usine
    lanes:
      - name: Ready
        sources: [{ label: ready-for-agent }]
      - name: Review
        sources: [{ label: ready-for-review }]
      - name: Merge
        sources: [{ label: ready-to-merge }]
workers:
${localWorkers([["local", 2]])}`,
  ],
  instanceFiles("")[1],
  ["loops/start-dev.md", loopFile("issue", "ready-for-agent")],
  ["loops/review-pr.md", loopFile("pr", "ready-for-review")],
  ["loops/rebase-pr.md", loopFile("pr", "conflicting", "priority: 1\n")],
  ["loops/triage.md", loopFile("issue", "bug")],
] as const;

describe("Worker scheduler lease order", () => {
  it.live("uses zero and logs when a priority expression fails, preserving lane order", () =>
    withInstance(
      pipelineFiles.map(([path, text]) => [
        path,
        path === "loops/start-dev.md"
          ? loopFile("issue", "ready-for-agent", "priority: '1 / 0'\n")
          : text,
      ]),
      () =>
        Effect.gen(function* () {
          const lines: Array<ReadonlyArray<unknown>> = [];
          const context = yield* schedulerContext([]).pipe(Effect.withLogger(logsIn(lines)));
          const scheduler = Context.get(context, StepExecutor);
          const status = Context.get(context, WorkerStatus);
          const agent = yield* developer;
          const reserve = (n: number, loop: string, label: string) =>
            scheduler
              .reserve(runOf(n), submission(agent, n, loop, [label]), Option.none())
              .pipe(Effect.withLogger(logsIn(lines)));
          const first = yield* reserve(1, "start-dev", "ready-for-agent");
          const second = yield* reserve(2, "start-dev", "ready-for-agent");
          const failing = yield* Effect.forkChild(reserve(3, "start-dev", "ready-for-agent"));
          const review = yield* Effect.forkChild(reserve(4, "review-pr", "ready-for-review"));
          yield* assertWaiting(review, "both slots are leased");

          assert.deepStrictEqual(
            (yield* status.queue).map(({ runId, position }) => [runId, position.priority]),
            [
              [runOf(4), 0],
              [runOf(3), 0],
            ],
          );
          const warnings = logged(lines, "Priority evaluation failed; using zero");
          assert.lengthOf(warnings, 3);
          assert.include(warnings[2], {
            runId: runOf(3),
            loop: "start-dev",
            expression: "1 / 0",
            errorTag: "ExpressionEvaluationError",
          });
          assert.property(warnings[2], "message");
          yield* first.release;
          yield* leaseOf(review);
          yield* assertWaiting(failing, "the later lane takes the freed slot");
          yield* second.release;
          yield* leaseOf(failing);
          assert.include(logged(lines, "Worker slot leased in lease order").at(-1), {
            priority: 0,
            loop: "start-dev",
          });
        }).pipe(Effect.scoped),
    ),
  );

  it.live("leases a freed slot to the Run furthest along the lanes, then keeps Event order", () =>
    withInstance(pipelineFiles, () =>
      Effect.gen(function* () {
        const lines: Array<ReadonlyArray<unknown>> = [];
        const context = yield* schedulerContext([]).pipe(Effect.withLogger(logsIn(lines)));
        const scheduler = Context.get(context, StepExecutor);
        const status = Context.get(context, WorkerStatus);
        const agent = yield* developer;
        const startDev = (second: number) =>
          scheduler.reserve(
            runOf(second),
            submission(agent, second, "start-dev", ["ready-for-agent"]),
            Option.none(),
          );
        const first = yield* startDev(1);
        const second = yield* startDev(2);
        const queued = yield* Effect.forEach([3, 4, 5, 6], (n) => Effect.forkChild(startDev(n)));
        const review = yield* Effect.forkChild(
          scheduler.reserve(
            runOf(7),
            submission(agent, 7, "review-pr", ["ready-for-review"]),
            Option.none(),
          ),
        );
        yield* assertWaiting(review, "both slots are leased");

        assert.deepStrictEqual(
          (yield* status.queue).map(({ runId }) => runId),
          [7, 3, 4, 5, 6].map(runOf),
        );

        yield* first.release;

        assert.strictEqual((yield* leaseOf(review)).worker, local);
        const [third, ...behind] = queued;
        assert(third !== undefined);
        yield* Effect.forEach(behind, (fiber) =>
          assertWaiting(fiber, "the review-pr Run took the freed slot"),
        );
        yield* second.release;

        assert.strictEqual((yield* leaseOf(third)).worker, local);
        yield* Effect.forEach(behind, (fiber) =>
          assertWaiting(fiber, "the earliest start-dev Event goes first"),
        );
        assert.deepStrictEqual(logged(lines, "Worker slot leased in lease order").slice(2), [
          {
            runId: runOf(7),
            loop: "review-pr",
            itemKey: "basaltbytes/usine#7",
            worker: local,
            priority: 0,
            positionSource: "lane",
            position: 2,
            lane: "Review",
            passed: 4,
          },
          {
            runId: runOf(3),
            loop: "start-dev",
            itemKey: "basaltbytes/usine#3",
            worker: local,
            priority: 0,
            positionSource: "lane",
            position: 1,
            lane: "Ready",
            passed: 0,
          },
        ]);
      }).pipe(Effect.scoped),
    ),
  );
  it.live("reads a queued Run's lane again once the plugin of its stream starts", () =>
    withInstance(pipelineFiles, () =>
      Effect.gen(function* () {
        const lines: Array<ReadonlyArray<unknown>> = [];
        const { config, agents } = yield* (yield* CurrentInstance).get;
        const context = yield* Layer.build(
          stepExecutorLayer(
            config,
            agents.map(({ agent }) => agent.brain),
          ).pipe(
            Layer.provideMerge(
              Layer.mergeAll(
                celWithStreams,
                itemProjectionReaderLayer,
                attachedSourcesLayer([gitHubPlugin, schedulePlugin], []),
              ),
            ),
            Layer.provide(recordingExecutor([], {})),
            Layer.provide(testAppLayer),
          ),
        ).pipe(Effect.withLogger(logsIn(lines)));
        const scheduler = Context.get(context, StepExecutor);
        const status = Context.get(context, WorkerStatus);
        const running = Context.get(context, RunningSources);
        const agent = yield* developer;
        const reserve = (n: number, loop: string, label: string) =>
          scheduler
            .reserve(runOf(n), submission(agent, n, loop, [label]), Option.none())
            .pipe(Effect.withLogger(logsIn(lines)));
        const first = yield* reserve(1, "start-dev", "ready-for-agent");
        const second = yield* reserve(2, "start-dev", "ready-for-agent");
        const ready = yield* Effect.forkChild(reserve(3, "start-dev", "ready-for-agent"));
        const review = yield* Effect.forkChild(reserve(4, "review-pr", "ready-for-review"));
        yield* assertWaiting(review, "both slots are leased");
        const lanes = status.queue.pipe(
          Effect.map((queue) =>
            queue.map(
              ({ runId, position }) =>
                [
                  runId,
                  Option.getOrNull(Option.map(position.lane, ({ name }): string => name)),
                ] as const,
            ),
          ),
        );
        const unread = yield* lanes;
        assert.deepStrictEqual(unread, [
          [runOf(3), null],
          [runOf(4), null],
        ]);

        yield* running.attach({
          plugin: gitHubPlugin,
          source: Option.some(gitHubLabelsSource),
          operations: new Map(),
          preflight: Option.none(),
        });

        const repositioned = yield* lanes.pipe(
          Effect.repeat({ until: (queue) => queue.every(([, lane]) => lane !== null) }),
          Effect.timeout("5 seconds"),
        );
        assert.deepStrictEqual(repositioned, [
          [runOf(4), "Review"],
          [runOf(3), "Ready"],
        ]);
        assert.includeDeepMembers(
          logged(
            lines,
            "The plugin of a queued Run's stream runs; the Run waits with the position it now reads",
          ),
          [
            {
              runId: runOf(4),
              loop: "review-pr",
              itemKey: "basaltbytes/usine#4",
              plugin: gitHubPlugin.name,
              priority: 0,
              positionSource: "lane",
              position: 2,
              lane: "Review",
            },
          ],
        );
        yield* first.release;
        assert.strictEqual((yield* leaseOf(review)).worker, local);
        yield* assertWaiting(ready, "the review-pr Run took the freed slot");
        yield* second.release;
        assert.strictEqual((yield* leaseOf(ready)).worker, local);
      }).pipe(Effect.scoped),
    ),
  );

  it.live(
    "reads the lane of a Run whose plugin starts between its position's read and its queueing",
    () =>
      withInstance(pipelineFiles, () =>
        Effect.gen(function* () {
          const { scheduler, queueLanes, sources } = yield* repositionContext;
          const agent = yield* developer;
          const reserve = (n: number) =>
            scheduler.reserve(
              runOf(n),
              submission(agent, n, "start-dev", ["ready-for-agent"]),
              Option.none(),
            );
          yield* reserve(1);
          yield* reserve(2);
          yield* Ref.set(sources.attachOnUnavailable, true);
          const waiting = yield* Effect.forkChild(reserve(3));
          yield* assertWaiting(waiting, "both slots are leased");

          // The watcher handled the attach before the Run was queued, so only the check after the
          // queueing finds the Run.
          const handled = yield* sources.handledAttach;
          assert.isTrue(handled);
          const lanes = yield* queueLanes.pipe(
            Effect.repeat({ until: (queue) => queue.every(([, lane]) => lane !== null) }),
            Effect.timeout("5 seconds"),
          );
          assert.deepStrictEqual(lanes, [[runOf(3), "Ready"]]);
        }).pipe(Effect.scoped),
      ),
  );

  it.live("requeues only the Runs that stay queued while their positions are read again", () =>
    withInstance(pipelineFiles, () =>
      Effect.gen(function* () {
        const { scheduler, queueLanes, sources, published, lines } = yield* repositionContext;
        const agent = yield* developer;
        const reserve = (n: number) =>
          scheduler.reserve(
            runOf(n),
            submission(agent, n, "start-dev", ["ready-for-agent"]),
            Option.none(),
          );
        const first = yield* reserve(1);
        yield* reserve(2);
        const canceled = yield* Effect.forkChild(reserve(3));
        const leased = yield* Effect.forkChild(reserve(4));
        const requeued = yield* Effect.forkChild(reserve(5));
        yield* assertWaiting(requeued, "both slots are leased");
        const before = published.length;

        yield* sources.attachGated;
        yield* Deferred.await(sources.reading);
        yield* Fiber.interrupt(canceled);
        yield* first.release;
        assert.strictEqual((yield* leaseOf(leased)).worker, local);
        yield* Deferred.succeed(sources.gate, undefined);

        const lanes = yield* queueLanes.pipe(
          Effect.repeat({ until: (queue) => queue.every(([, lane]) => lane !== null) }),
          Effect.timeout("5 seconds"),
        );
        assert.deepStrictEqual(lanes, [[runOf(5), "Ready"]]);
        assert.deepStrictEqual(
          logged(lines, "The Run left the queue before its position was read again"),
          [3, 4].map((n) => ({
            runId: runOf(n),
            loop: "start-dev",
            itemKey: `basaltbytes/usine#${n}`,
            plugin: gitHubPlugin.name,
          })),
        );
        assert.includeDeepMembers(published.slice(before), [
          {
            audience: { _tag: "Loop", loop: LoopName.make("start-dev") },
            target: { kind: "run", id: runOf(5) },
          },
        ]);

        // The queue holds the requeued copy, which a cancellation still removes.
        yield* Fiber.interrupt(requeued);
        const emptied = yield* queueLanes;
        assert.deepStrictEqual(emptied, []);
      }).pipe(Effect.scoped),
    ),
  );
});

/**
 * Builds the scheduler with the bundled plugins stopped, over sources that can attach the GitHub
 * source at chosen moments: `attachOnUnavailable` attaches it the next time a Run's labels can't be
 * read, and waits until the scheduler's watcher has handled that attach; `attachGated` attaches it
 * with a `labels` handler that signals `reading` and waits for `gate`.
 */
const repositionContext = Effect.gen(function* () {
  const { config, agents } = yield* (yield* CurrentInstance).get;
  const published: Array<ScopedChange> = [];
  const lines: Array<ReadonlyArray<unknown>> = [];
  const attachOnUnavailable = yield* Ref.make(false);
  const handled = yield* Deferred.make<void>();
  const reading = yield* Deferred.make<void>();
  const gate = yield* Deferred.make<void>();
  const scope = yield* Effect.scope;
  const gatedSource: TriggerSource = {
    ...gitHubLabelsSource,
    labels: Option.some((stream, payload) =>
      Deferred.succeed(reading, undefined).pipe(
        Effect.andThen(Deferred.await(gate)),
        Effect.andThen(gitHubLabels(stream, payload)),
      ),
    ),
  };
  const wrapped = Layer.effect(
    TriggerSources,
    Effect.gen(function* () {
      const real = yield* TriggerSources;
      const { attach } = yield* RunningSources;
      const changes = yield* Queue.unbounded<ReadonlySet<PluginName>>();
      // Counts the watcher's pulls: once it pulls after an attach, it has handled that attach.
      const pulls = yield* SubscriptionRef.make(0);
      yield* real.attachedChanges.pipe(
        Stream.runForEach((attached) => Queue.offer(changes, attached)),
        Effect.forkScoped,
      );
      const labels: TriggerSources["Service"]["labels"] = (stream, payload) =>
        real.labels(stream, payload).pipe(
          Effect.tapError(() =>
            Effect.gen(function* () {
              if (!(yield* Ref.getAndSet(attachOnUnavailable, false))) return;
              const before = yield* SubscriptionRef.get(pulls);
              yield* attach({
                plugin: gitHubPlugin,
                source: Option.some(gitHubLabelsSource),
                operations: new Map(),
                preflight: Option.none(),
              }).pipe(Scope.provide(scope));
              yield* SubscriptionRef.changes(pulls).pipe(
                Stream.takeUntil((count) => count > before),
                Stream.runDrain,
              );
              yield* Deferred.succeed(handled, undefined);
            }),
          ),
        );
      return TriggerSources.of({
        ...real,
        labels,
        attachedChanges: Stream.fromEffectRepeat(
          SubscriptionRef.update(pulls, (count) => count + 1).pipe(
            Effect.andThen(Queue.take(changes)),
          ),
        ),
      });
    }),
  );
  const sourcesLayer = Layer.merge(
    wrapped,
    Layer.effectContext(
      Effect.map(RunningSources, (running) => Context.make(RunningSources, running)),
    ),
  ).pipe(Layer.provide(attachedSourcesLayer([gitHubPlugin, schedulePlugin], [])));
  const context = yield* Layer.build(
    stepExecutorLayer(
      config,
      agents.map(({ agent }) => agent.brain),
    ).pipe(
      Layer.provideMerge(Layer.mergeAll(celWithStreams, itemProjectionReaderLayer, sourcesLayer)),
      Layer.provide(recordingExecutor([], {})),
      Layer.provide(testAppLayer),
      Layer.provide(
        Layer.succeed(ChangeBus, {
          publish: (changes) => Effect.sync(() => published.push(...changes)),
          open: Effect.succeed({ revision: 0, history: [], live: Stream.never }),
        }),
      ),
    ),
  ).pipe(Effect.withLogger(logsIn(lines)));
  const running = Context.get(context, RunningSources);
  const queueLanes = Context.get(context, WorkerStatus).queue.pipe(
    Effect.map((queue) =>
      queue.map(({ runId, position }) => [
        runId,
        Option.getOrNull(Option.map(position.lane, ({ name }): string => name)),
      ]),
    ),
  );
  return {
    scheduler: Context.get(context, StepExecutor),
    queueLanes,
    published,
    lines,
    sources: {
      attachOnUnavailable,
      handledAttach: Deferred.isDone(handled),
      attachGated: running
        .attach({
          plugin: gitHubPlugin,
          source: Option.some(gatedSource),
          operations: new Map(),
          preflight: Option.none(),
        })
        .pipe(Scope.provide(scope)),
      reading,
      gate,
    },
  };
});

describe("Worker scheduler slots occupied by Attempts that already run", () => {
  it.live(
    "count at once, even past max_concurrent_attempts, and take slots from new Attempts until enough end",
    () =>
      withWorkers(
        localWorkers([
          ["local", 1],
          ["spare", 1],
        ]),
        () =>
          Effect.gen(function* () {
            const lines: Array<ReadonlyArray<unknown>> = [];
            const scheduler = yield* startScheduler([]);
            const agent = yield* developer;
            const first = yield* scheduler.occupy(local, AttemptId.make("running-1"));
            const second = yield* scheduler
              .occupy(local, AttemptId.make("running-2"))
              .pipe(Effect.withLogger(logsIn(lines)));
            assert.deepStrictEqual(
              logged(
                lines,
                "An Attempt that already runs on the Worker occupies a slot beyond its max_concurrent_attempts; the Worker takes no new Attempt until enough of its Attempts end",
              ),
              [{ worker: local, running: 2, slots: 1 }],
            );
            const onLocal = yield* Effect.forkChild(
              scheduler.reserve(runOf(1), submission(agent, 1), Option.some(local)),
            );
            yield* assertWaiting(onLocal, "two Attempts run on local's one slot");
            const fresh = yield* scheduler.reserve(runOf(2), submission(agent, 2), Option.none());
            assert.strictEqual(fresh.worker, spare);
            yield* first.release;
            yield* assertWaiting(onLocal, "the first Attempt's slot retired");
            yield* second.release;

            assert.strictEqual((yield* leaseOf(onLocal)).worker, local);
          }).pipe(Effect.scoped),
      ),
  );
});

describe("Worker scheduler on reload", () => {
  it.live("occupy no slot of a Worker the scheduler does not have, and warn", () =>
    withWorkers(localWorkers([["local", 1]]), () =>
      Effect.gen(function* () {
        const lines: Array<ReadonlyArray<unknown>> = [];
        const scheduler = yield* startScheduler([]);
        const gone = WorkerName.make("gone");
        const lease = yield* scheduler
          .occupy(gone, AttemptId.make("running-1"))
          .pipe(Effect.withLogger(logsIn(lines)));
        assert.deepStrictEqual(
          logged(
            lines,
            "An Attempt already runs on a Worker the scheduler does not have; it occupies no slot, and that Worker takes no new Attempt",
          ),
          [{ worker: gone }],
        );
        yield* lease.release;
        const currentWorkers = yield* scheduler.workers;
        assert.deepStrictEqual(currentWorkers, [local]);
        const agent = yield* developer;
        const decodedValue26 = yield* scheduler.reserve(
          runOf(1),
          submission(agent, 1),
          Option.none(),
        );
        assert.strictEqual(decodedValue26.worker, local);
      }).pipe(Effect.scoped),
    ),
  );

  it.live(
    "a reload that pauses a Worker sends new Runs elsewhere without a preflight, and one that resumes it admits a waiting Run",
    () =>
      withWorkers(
        localWorkers([
          ["local", 1],
          ["spare", 1],
        ]),
        (root) =>
          Effect.gen(function* () {
            const instances = yield* CurrentInstance;
            const lines: Array<ReadonlyArray<unknown>> = [];
            const preflighted: Array<string> = [];
            const scheduler = yield* startScheduler(preflighted);
            const agent = yield* developer;
            const first = yield* scheduler.reserve(runOf(1), submission(agent, 1), Option.none());
            assert.strictEqual(first.worker, local);
            const checks = preflighted.length;

            yield* writeInstanceFiles(root, [
              ["usine.yaml", usineYaml(pausedWorker("local", 1) + localWorkers([["spare", 1]]))],
            ]);
            const paused = yield* instances.reload.pipe(Effect.withLogger(logsIn(lines)));
            assert.deepStrictEqual(paused.workers.changed, [local]);
            assert.strictEqual(preflighted.length, checks, "pausing runs no preflight");
            assert.deepStrictEqual(
              logged(
                lines,
                "Worker paused by a reload; it takes no new Attempt, and its running Attempts finish",
              ),
              [{ worker: local, running: 1 }],
            );
            yield* first.release;
            const second = yield* scheduler.reserve(runOf(2), submission(agent, 2), Option.none());
            assert.strictEqual(second.worker, spare);
            const waiting = yield* Effect.forkChild(
              scheduler.reserve(runOf(3), submission(agent, 3), Option.none()),
            );
            yield* assertWaiting(waiting, "spare is full and local is paused");

            yield* writeLocalWorkers(root, [
              ["local", 1],
              ["spare", 1],
            ]);
            yield* instances.reload.pipe(Effect.withLogger(logsIn(lines)));
            assert.strictEqual((yield* leaseOf(waiting)).worker, local);
            assert.strictEqual(preflighted.length, checks, "resuming runs no preflight");
            assert.deepStrictEqual(
              logged(lines, "Worker resumed by a reload; it takes new Attempts now"),
              [{ worker: local, slots: 1, running: 0 }],
            );
          }).pipe(Effect.scoped),
      ),
  );

  it.effect(
    "fails an Attempt on a Worker out of disk space for a retry and holds the Worker until a preflight passes",
    () =>
      withWorkers(localWorkers([["local", 1]]), () =>
        Effect.gen(function* () {
          const preflighted: Array<string> = [];
          const message =
            'SSH worker "local" has 1.0 GiB free on /, below its threshold of 10 GiB.';
          const context = yield* schedulerContext(preflighted, {
            prepareFailure: WorkerCapabilityError.make({
              worker: local,
              capability: "disk",
              message,
              cause: new Error("/=1.0 GiB"),
            }),
          });
          const steps = Context.get(context, StepExecutor);
          const status = Context.get(context, WorkerStatus);
          const agent = yield* developer;

          const failure = yield* steps
            .execute(executionOf(submission(agent, 1), 1), executionSink)
            .pipe(Effect.flip);
          assert.strictEqual(failure._tag, "InfraFailure");
          const unavailable = yield* status.unavailable;
          assert.deepStrictEqual(unavailable, [{ worker: local, message }]);
          const prerequisites = (yield* status.preflights).find(
            ({ worker }) => worker === local,
          )?.prerequisites;
          assert(prerequisites !== undefined && Option.isSome(prerequisites));
          assert(prerequisites.value._tag === "Failed");
          assert.deepStrictEqual(prerequisites.value.capability, Option.some("disk"));
          assert.strictEqual(
            (yield* status.slots).find(({ worker }) => worker === local)?.capacity,
            0,
          );

          yield* TestClock.adjust("1 minute");
          const recovered = yield* status.unavailable;
          assert.deepStrictEqual(recovered, []);
          assert.lengthOf(preflighted, 2);
        }).pipe(Effect.scoped),
      ),
  );

  it.effect(
    "retries a failed read of the commit author only while it reattaches an Attempt, and never a refusal",
    () =>
      withWorkers(localWorkers([["local", 1]]), () =>
        Effect.gen(function* () {
          const { config, agents } = yield* (yield* CurrentInstance).get;
          const answers: Array<Effect.Success<GitHubIdentity["Service"]["writer"]> | number> = [];
          const identity = Layer.mock(GitHubIdentity)({
            kind: "app",
            writer: Effect.suspend(() => {
              const answer = answers.shift();
              assert(answer !== undefined, "the commit author is read once too often");
              return typeof answer === "number"
                ? Effect.fail(
                    GitHubApiError.make({
                      operation: "read-bot-account",
                      status: Option.some(answer),
                      message: `GitHub answered with status ${answer}.`,
                    }),
                  )
                : Effect.succeed(answer);
            }),
          });
          const stopped = "The test stops after the author is read.";
          const context = yield* Layer.build(
            stepExecutorLayer(
              config,
              agents.map(({ agent }) => agent.brain),
            ).pipe(
              Layer.provide(schedulerTestLayer),
              Layer.provide(
                recordingExecutor([], {
                  prepareFailure: WorkerCapabilityError.make({
                    worker: local,
                    capability: "machine",
                    message: stopped,
                    cause: "stop",
                  }),
                }),
              ),
              Layer.provide(identity),
              Layer.provide(testAppLayer),
            ),
          );
          const steps = Context.get(context, StepExecutor);
          const agent = yield* developer;
          const first = executionOf(submission(agent, 1), 1);
          const reattachment = StepExecution.make({ ...first, reattach: true });
          const app = AppWriter.make({
            slug: AppSlug.make("usine-test"),
            account: testWriterAccount,
          });

          answers.push(502);
          const started = yield* steps.execute(first, executionSink).pipe(Effect.flip);
          assert.include(started.message, "status 502");

          answers.push(502, 502, app);
          const retried = yield* steps
            .execute(reattachment, executionSink)
            .pipe(Effect.flip, Effect.forkChild);
          yield* TestClock.adjust("1 minute");
          assert.include((yield* Fiber.join(retried)).message, stopped);

          answers.push(403);
          const refused = yield* steps.execute(reattachment, executionSink).pipe(Effect.flip);
          assert.include(refused.message, "status 403");
          assert.lengthOf(answers, 0);
        }).pipe(Effect.scoped),
      ),
  );

  it.live("a reload that raises max_concurrent_attempts admits a waiting Run at once", () =>
    withWorkers(localWorkers([["local", 1]]), (root) =>
      Effect.gen(function* () {
        const instances = yield* CurrentInstance;
        const lines: Array<ReadonlyArray<unknown>> = [];
        const scheduler = yield* startScheduler([]);
        const agent = yield* developer;
        const first = yield* scheduler.reserve(runOf(1), submission(agent, 1), Option.none());
        const waiting = yield* Effect.forkChild(
          scheduler.reserve(runOf(2), submission(agent, 2), Option.none()),
        );
        yield* assertWaiting(waiting, "one slot is leased");

        yield* writeLocalWorkers(root, [["local", 2]]);
        const report = yield* instances.reload.pipe(Effect.withLogger(logsIn(lines)));
        assert.deepStrictEqual(report.workers.changed, [local]);
        const second = yield* leaseOf(waiting);
        assert.strictEqual(second.worker, local);
        assert.strictEqual(first.worker, local);
        assert.deepStrictEqual(
          logged(lines, "Worker slots resized by a reload; running Attempts continue"),
          [{ worker: local, slotsBefore: 1, slotsAfter: 2, running: 1 }],
        );
      }).pipe(Effect.scoped),
    ),
  );

  it.live(
    "a Worker a reload adds is preflighted with every rostered brain, then takes Attempts",
    () =>
      withWorkers(localWorkers([["local", 1]]), (root) =>
        Effect.gen(function* () {
          const instances = yield* CurrentInstance;
          const preflighted: Array<string> = [];
          const images: Array<PreflightImage | undefined> = [];
          const scheduler = yield* startScheduler(preflighted, { images });
          const agent = yield* developer;
          yield* scheduler.reserve(runOf(1), submission(agent, 1), Option.none());
          const waiting = yield* Effect.forkChild(
            scheduler.reserve(runOf(2), submission(agent, 2), Option.none()),
          );
          assert.deepStrictEqual(images, ["pull"], "startup pulls the attempt image");
          preflighted.length = 0;

          yield* writeLocalWorkers(root, [
            ["local", 1],
            ["spare", 2],
          ]);
          const report = yield* instances.reload;
          assert.deepStrictEqual(report.workers.added, [spare]);
          assert.deepStrictEqual(preflighted, ["spare x2: gpt-5.6-sol"]);
          assert.deepStrictEqual(images, ["pull", "defer"], "a reload pulls no image");

          assert.strictEqual((yield* leaseOf(waiting)).worker, spare);
        }).pipe(Effect.scoped),
      ),
  );

  it.effect(
    "keeps a Worker that a reload found without its image out of scheduling until a pull preflight passes",
    () =>
      withWorkers(localWorkers([["local", 1]]), (root) =>
        Effect.gen(function* () {
          const instances = yield* CurrentInstance;
          const preflighted: Array<string> = [];
          const images: Array<PreflightImage | undefined> = [];
          const failing: Array<string> = [];
          const pulling = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const context = yield* schedulerContext(preflighted, {
            images,
            failing,
            missingImage: ["spare"],
            pulling: Deferred.succeed(pulling, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
            ),
          });
          const scheduler = Context.get(context, StepExecutor);
          const status = Context.get(context, WorkerStatus);
          const agent = yield* developer;
          const first = yield* scheduler.reserve(runOf(1), submission(agent, 1), Option.none());
          const waiting = yield* Effect.forkChild(
            scheduler.reserve(runOf(2), submission(agent, 2), Option.none()),
          );
          yield* writeLocalWorkers(root, [
            ["local", 1],
            ["spare", 1],
          ]);

          const report = yield* instances.reload;

          assert.deepStrictEqual(report.workers.added, [spare]);
          yield* Deferred.await(pulling);
          assert.deepStrictEqual(images, ["pull", "defer", "pull"]);
          const pullingMessages = yield* status.unavailable;
          assert.deepStrictEqual(pullingMessages, [
            {
              worker: spare,
              message: `The worker doesn't have the attempt image ${MISSING_IMAGE}; it takes attempts once a preflight pulls and checks it.`,
            },
          ]);
          assert.isUndefined(waiting.pollUnsafe(), "no Run leases the Worker during the pull");

          failing.push("spare");
          yield* Deferred.succeed(release, undefined);
          const failed = yield* status.unavailable.pipe(
            Effect.repeat({
              until: (unavailable) => unavailable[0]?.message.includes("2 GiB") === true,
            }),
          );
          assert.deepStrictEqual(
            failed.map(({ worker }) => worker),
            [spare],
          );
          assert.isUndefined(waiting.pollUnsafe(), "a failed pull preflight keeps the Worker out");
          yield* TestClock.adjust("1 minute");
          assert.deepStrictEqual(images, ["pull", "defer", "pull", "pull"], "the retry pulls");

          failing.length = 0;
          yield* TestClock.adjust("2 minutes");
          const lease = yield* Fiber.join(waiting);
          assert.strictEqual(lease.worker, spare);
          assert.deepStrictEqual(images, ["pull", "defer", "pull", "pull", "pull"]);
          yield* lease.release;
          yield* first.release;

          yield* status.runPreflight(spare);
          assert.strictEqual(images.at(-1), "pull", "an on-demand preflight pulls the image");
        }).pipe(Effect.scoped),
      ),
  );

  it.effect(
    "a later reload doesn't wait for the pull preflight of a missing image or for its retry",
    () =>
      withWorkers(localWorkers([["local", 1]]), (root) =>
        Effect.gen(function* () {
          const instances = yield* CurrentInstance;
          const images: Array<PreflightImage | undefined> = [];
          const failing: Array<string> = [];
          const pulls = yield* Queue.unbounded<void>();
          const turns = yield* Queue.unbounded<void>();
          const context = yield* schedulerContext([], {
            images,
            failing,
            missingImage: ["spare"],
            pulling: Queue.offer(pulls, undefined).pipe(Effect.andThen(Queue.take(turns))),
          });
          const status = Context.get(context, WorkerStatus);
          const reload = (workers: LocalWorkers) =>
            writeLocalWorkers(root, workers).pipe(
              Effect.andThen(Effect.forkChild(instances.reload)),
              Effect.flatMap((reloading) =>
                Fiber.join(reloading).pipe(Effect.timeout("3 seconds"), TestClock.withLive),
              ),
            );

          yield* reload([
            ["local", 1],
            ["spare", 1],
          ]);
          yield* Queue.take(pulls);
          const whilePulling = yield* reload([
            ["local", 1],
            ["spare", 1],
            ["third", 1],
          ]);
          assert.deepStrictEqual(whilePulling.workers.added, [WorkerName.make("third")]);

          failing.push("spare");
          yield* Queue.offer(turns, undefined);
          yield* status.unavailable.pipe(
            Effect.repeat({ until: ([first]) => first?.message.includes("2 GiB") === true }),
          );
          yield* TestClock.adjust("1 minute");
          yield* Queue.take(pulls);
          const whileRetrying = yield* reload([
            ["local", 1],
            ["spare", 1],
            ["third", 1],
            ["fourth", 1],
          ]);
          assert.deepStrictEqual(whileRetrying.workers.added, [WorkerName.make("fourth")]);
          assert.deepStrictEqual(images, ["pull", "defer", "pull", "defer", "pull", "defer"]);

          failing.length = 0;
          yield* Queue.offer(turns, undefined);
          const recovered = yield* status.unavailable.pipe(
            Effect.repeat({ until: (unavailable) => unavailable.length === 0 }),
          );
          assert.deepStrictEqual(recovered, []);
        }).pipe(Effect.scoped),
      ),
  );

  it.live(
    "interrupts the pull preflight of a missing image when a reload checks the Worker again or removes it",
    () =>
      withWorkers(localWorkers([["local", 1]]), (root) =>
        Effect.gen(function* () {
          const instances = yield* CurrentInstance;
          const preflighted: Array<string> = [];
          const pulls = yield* Queue.unbounded<void>();
          const interrupted = yield* Queue.unbounded<void>();
          const context = yield* schedulerContext(preflighted, {
            missingImage: ["spare"],
            pulling: Queue.offer(pulls, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() => Queue.offer(interrupted, undefined)),
            ),
          });
          const status = Context.get(context, WorkerStatus);
          const interruption = Queue.take(interrupted).pipe(Effect.timeout("3 seconds"));
          yield* writeLocalWorkers(root, [
            ["local", 1],
            ["spare", 1],
          ]);
          yield* instances.reload;
          yield* Queue.take(pulls);
          assert.strictEqual(preflighted.at(-1), "spare x1: gpt-5.6-sol");

          yield* writeInstanceFiles(root, [
            [
              "agents/developer.md",
              "---\nharness: codex\nmodel: gpt-5.5\neffort: high\n---\nImplement the issue.\n",
            ],
          ]);
          yield* instances.reload;
          yield* interruption;
          yield* Queue.take(pulls);
          assert.strictEqual(
            preflighted.at(-1),
            "spare x1: gpt-5.5",
            "the reload that checks the Worker again starts a pull for the new roster",
          );

          yield* writeLocalWorkers(root, [["local", 1]]);
          yield* instances.reload;
          yield* interruption;
          const unavailable = yield* status.unavailable;
          assert.deepStrictEqual(unavailable, []);
        }).pipe(Effect.scoped),
      ),
  );

  it.live(
    "refuses a reload whose added Worker fails preflight, and the Worker takes no Attempt",
    () =>
      withWorkers(localWorkers([["local", 1]]), (root) =>
        Effect.gen(function* () {
          const instances = yield* CurrentInstance;
          const running = yield* instances.get;
          const scheduler = yield* startScheduler([], { failing: ["gpu"] });
          const agent = yield* developer;
          yield* scheduler.reserve(runOf(1), submission(agent, 1), Option.none());
          const waiting = yield* Effect.forkChild(
            scheduler.reserve(runOf(2), submission(agent, 2), Option.none()),
          );

          yield* writeLocalWorkers(root, [
            ["local", 1],
            ["gpu", 1],
          ]);
          const failure = yield* Effect.flip(instances.reload);
          assert(failure._tag === "ReloadPreflightError", failure._tag);
          assert.deepStrictEqual(failure.workers, [WorkerName.make("gpu")]);
          assert.deepStrictEqual(failure.agents, []);
          assert.include(failure.message, 'worker "gpu" (added or given more slots by the reload)');
          assert.include(failure.message, "less than 1.5 GiB per Attempt");
          const currentInstance = yield* instances.get;
          assert.strictEqual(currentInstance, running);
          const currentWorkers = yield* scheduler.workers;
          assert.deepStrictEqual(currentWorkers, [local]);
          yield* assertWaiting(waiting, "the refused Worker has no slot");
        }).pipe(Effect.scoped),
      ),
  );

  it.live("refuses a reload that renames a Worker or changes its kind, naming the field", () =>
    withWorkers(
      localWorkers([
        ["local", 1],
        ["spare", 1],
      ]),
      (root) =>
        Effect.gen(function* () {
          const instances = yield* CurrentInstance;
          const running = yield* instances.get;
          yield* startScheduler([]);

          yield* writeLocalWorkers(root, [
            ["local", 1],
            ["extra", 1],
          ]);
          const renamed = yield* Effect.flip(instances.reload);
          assert(renamed._tag === "RestartRequiredError", renamed._tag);
          assert.deepStrictEqual(renamed.fields, ["workers.spare.name"]);
          assert.include(renamed.message, 'worker "spare" was renamed to "extra"');
          assert.include(renamed.message, "Restart usine up");

          yield* writeInstanceFiles(root, [
            ["usine.yaml", usineYaml(`${localWorkers([["local", 1]])}${sshWorker("spare", 1)}`)],
          ]);
          const rekinded = yield* Effect.flip(instances.reload);
          assert(rekinded._tag === "RestartRequiredError", rekinded._tag);
          assert.deepStrictEqual(rekinded.fields, ["workers.spare.kind"]);
          assert.include(rekinded.message, 'worker "spare" changed kind from local to ssh');
          const currentInstance = yield* instances.get;
          assert.strictEqual(currentInstance, running);
        }).pipe(Effect.scoped),
    ),
  );

  it.live(
    "refuses a reload that adds a Worker of another kind, and adds one of the same kind",
    () =>
      withWorkers(localWorkers([["local", 1]]), (root) =>
        Effect.gen(function* () {
          const instances = yield* CurrentInstance;
          const running = yield* instances.get;
          const scheduler = yield* startScheduler([]);

          yield* writeInstanceFiles(root, [
            ["usine.yaml", usineYaml(`${localWorkers([["local", 1]])}${sshWorker("remote", 1)}`)],
          ]);
          const unserved = yield* Effect.flip(instances.reload);
          assert(unserved._tag === "RestartRequiredError", unserved._tag);
          assert.deepStrictEqual(unserved.fields, ["workers.remote.kind"]);
          assert.include(
            unserved.message,
            'worker "remote" has kind ssh, and the running workers have kind local',
          );
          const unchanged = yield* instances.get;
          assert.strictEqual(unchanged, running);
          const unchangedWorkers = yield* scheduler.workers;
          assert.deepStrictEqual(unchangedWorkers, [WorkerName.make("local")]);

          yield* writeLocalWorkers(root, [
            ["local", 1],
            ["third", 1],
          ]);
          yield* instances.reload;
          const addedWorkers = yield* scheduler.workers;
          assert.deepStrictEqual(addedWorkers, [
            WorkerName.make("local"),
            WorkerName.make("third"),
          ]);
        }).pipe(Effect.scoped),
      ),
  );
});

/**
 * Returns an SSH Worker behind the Gateway `usine-gateway`, with its admin token in the variable
 * `tokenEnv`, that holds the credentials of `llmProviders`.
 */
const gatewaySshWorker = (
  name: string,
  max: number,
  tokenEnv: string,
  llmProviders: ReadonlyArray<string> = [],
) => `${sshWorker(name, max)}    gateway:
      domain: gw.test
      destination: usine-gateway
      admin_token_env: ${tokenEnv}
      llm_providers: [${llmProviders.join(", ")}]
`;

/**
 * Builds the SSH scheduler over a `recordingExecutor` of kind `ssh` that records preflights, Worker
 * additions, and removals in `events`, and each added address in `added`. `environment` is the
 * orchestrator's environment.
 */
const sshSchedulerContext = (
  events: Array<string>,
  options: {
    readonly added?: Array<SshWorkerAddress>;
    readonly environment?: Record<string, string>;
    readonly failing?: ReadonlyArray<string>;
    readonly images?: Array<PreflightImage | undefined>;
    readonly missingImage?: ReadonlyArray<string>;
  } = {},
) =>
  Effect.gen(function* () {
    const { config, agents } = yield* (yield* CurrentInstance).get;
    const { added: _added, environment: _environment, failing, ...executorOptions } = options;
    const machines = Layer.succeed(SshWorkers)({
      addWorker: (address) =>
        Effect.sync(() => {
          events.push(`add ${address.name}`);
          options.added?.push(address);
        }),
      removeWorker: (worker) =>
        Effect.sync(() => {
          events.push(`remove ${worker}`);
        }),
    });
    return yield* Layer.build(
      sshStepExecutorLayer(
        config,
        agents.map(({ agent }) => agent.brain),
      ).pipe(
        Layer.provide(schedulerTestLayer),
        Layer.provide(
          recordingExecutor(events, { ...executorOptions, kind: "ssh", failing: failing ?? [] }),
        ),
        Layer.provide(machines),
        Layer.provide(testAppLayer),
        Layer.provide(
          ConfigProvider.layer(ConfigProvider.fromEnv({ env: options.environment ?? {} })),
        ),
      ),
    );
  });

/** Starts the SSH scheduler of `sshSchedulerContext`. */
const startSshScheduler = (...args: Parameters<typeof sshSchedulerContext>) =>
  Effect.map(sshSchedulerContext(...args), (context) => Context.get(context, StepExecutor));

const build1 = WorkerName.make("build-1");
const build2 = WorkerName.make("build-2");
const build3 = WorkerName.make("build-3");
const TOKEN_ENV = "USINE_TEST_GATEWAY_TWO_TOKEN";

/** Returns an SSH Worker that creates a Hetzner Cloud server for each Attempt. */
const provisionedSshWorker = (name: string, max: number, serverType = "cx33") => `  - name: ${name}
    kind: ssh
    max_concurrent_attempts: ${max}
    root: /home/usine/.usine
    provisioner:
      provider: hetzner
      token_env: USINE_TEST_HCLOUD_TOKEN
      server_type: ${serverType}
      location: nbg1
      image: usine-worker-test
      ssh_key: usine-orchestrator
      api_keys:
        anthropic: USINE_TEST_ANTHROPIC_KEY
`;

describe("SSH Workers on reload", () => {
  it.live("adds a provisioned SSH Worker and applies changed provisioner settings", () =>
    withWorkers(sshWorker("build-1", 1), (root) =>
      Effect.gen(function* () {
        const instances = yield* CurrentInstance;
        const events: Array<string> = [];
        const added: Array<SshWorkerAddress> = [];
        const environment: Record<string, string> = {};
        yield* startSshScheduler(events, { added, environment });

        yield* writeInstanceFiles(root, [
          ["usine.yaml", usineYaml(`${sshWorker("build-1", 1)}${provisionedSshWorker("pool", 2)}`)],
        ]);
        const unset = yield* Effect.flip(instances.reload);
        assert(unset._tag === "ReloadPreflightError", unset._tag);
        assert.include(
          unset.message,
          'The hetzner API token for SSH worker "pool" is missing: USINE_TEST_HCLOUD_TOKEN is not set',
        );
        assert.include(unset.message, "set provisioner.token_env to a variable");

        environment.USINE_TEST_HCLOUD_TOKEN = "hcloud-token";
        environment.USINE_TEST_ANTHROPIC_KEY = "sk-ant-api-key";
        const report = yield* instances.reload;
        assert.deepStrictEqual(report.workers.added, [WorkerName.make("pool")]);
        const address = added.at(-1);
        assert(address !== undefined && address.machine._tag === "Provisioned");
        const { provisioner } = address.machine;
        assert.strictEqual(provisioner.provider, "hetzner");
        assert.strictEqual(Redacted.value(provisioner.token), "hcloud-token");
        assert.deepStrictEqual(
          Object.entries(provisioner.apiKeys).map(([provider, key]) => [
            provider,
            Redacted.value(key),
          ]),
          [["anthropic", "sk-ant-api-key"]],
        );

        yield* writeInstanceFiles(root, [
          [
            "usine.yaml",
            usineYaml(`${sshWorker("build-1", 1)}${provisionedSshWorker("pool", 2, "cpx32")}`),
          ],
        ]);
        const changed = yield* instances.reload;
        assert.deepStrictEqual(changed.workers.changed, [WorkerName.make("pool")]);
        const updated = added.at(-1);
        assert(updated !== undefined && updated.machine._tag === "Provisioned");
        assert(updated.machine.provisioner.provider === "hetzner");
        assert.strictEqual(updated.machine.provisioner.serverType, "cpx32");
      }).pipe(Effect.scoped),
    ),
  );

  it.live(
    "gives the engine the Gateway as the credential holder of the providers it lists, as of the latest accepted reload",
    () =>
      withWorkers(
        `${gatewaySshWorker("build-1", 1, TOKEN_ENV, ["anthropic-messages"])}${gatewaySshWorker("build-2", 1, TOKEN_ENV, ["anthropic-messages"])}`,
        (root) =>
          Effect.gen(function* () {
            const instances = yield* CurrentInstance;
            const context = yield* sshSchedulerContext([], {
              environment: { [TOKEN_ENV]: "admin-token" },
            });
            const holders = Context.get(context, CredentialHolders);
            const gateway = GatewayCredentialHolder.make({
              destination: SshDestination.make("usine-gateway"),
            });
            const own = (worker: WorkerName) => WorkerCredentialHolder.make({ worker });
            const claude = { harness: Harness.make("claude"), model: ModelId.make("claude-test") };
            const codex = { harness: Harness.make("codex"), model: ModelId.make("gpt-test") };
            const started = yield* holders.current;
            assert.deepStrictEqual(started(build1, claude), gateway);
            assert.deepStrictEqual(started(build2, claude), gateway);
            // The Gateway doesn't list Codex's provider, so Codex uses each Worker's own login.
            assert.deepStrictEqual(started(build1, codex), own(build1));

            yield* writeInstanceFiles(root, [
              [
                "usine.yaml",
                usineYaml(
                  `${gatewaySshWorker("build-1", 1, TOKEN_ENV, ["anthropic-messages", "openai-responses"])}${gatewaySshWorker("build-2", 1, TOKEN_ENV, ["anthropic-messages"])}`,
                ),
              ],
            ]);
            const report = yield* instances.reload;
            assert.deepStrictEqual(report.workers.changed, [build1]);
            const reloaded = yield* holders.current;
            assert.deepStrictEqual(reloaded(build1, codex), gateway);
            assert.deepStrictEqual(reloaded(build2, codex), own(build2));
            assert.deepStrictEqual(reloaded(build2, claude), gateway);
          }).pipe(Effect.scoped),
      ),
  );

  it.live(
    "adds an SSH Worker to the executor before its preflight, with its Gateway's admin token read at the reload",
    () =>
      withWorkers(sshWorker("build-1", 1), (root) =>
        Effect.gen(function* () {
          const instances = yield* CurrentInstance;
          const events: Array<string> = [];
          const added: Array<SshWorkerAddress> = [];
          const environment: Record<string, string> = {};
          const scheduler = yield* startSshScheduler(events, { added, environment });
          const agent = yield* developer;
          yield* scheduler.reserve(runOf(1), submission(agent, 1), Option.none());
          const waiting = yield* Effect.forkChild(
            scheduler.reserve(runOf(2), submission(agent, 2), Option.none()),
          );
          events.length = 0;

          environment[TOKEN_ENV] = "admin-token-set-after-startup";
          yield* writeInstanceFiles(root, [
            [
              "usine.yaml",
              usineYaml(`${sshWorker("build-1", 1)}${gatewaySshWorker("build-2", 1, TOKEN_ENV)}`),
            ],
          ]);
          const report = yield* instances.reload;
          assert.deepStrictEqual(report.workers.added, [build2]);
          assert.deepStrictEqual(events, ["add build-2", "build-2 x1: gpt-5.6-sol"]);
          const address = added.find(({ name }) => name === build2);
          assert(address !== undefined && Option.isSome(address.gateway));
          assert.strictEqual(address.gateway.value.destination, "usine-gateway");
          assert.strictEqual(
            Redacted.value(address.gateway.value.adminToken),
            "admin-token-set-after-startup",
          );

          assert.strictEqual((yield* leaseOf(waiting)).worker, build2);
        }).pipe(Effect.scoped),
      ),
  );

  it.live(
    "refuses a reload whose new SSH Worker's admin token variable is unset, naming the variable",
    () =>
      withWorkers(sshWorker("build-1", 1), (root) =>
        Effect.gen(function* () {
          const instances = yield* CurrentInstance;
          const running = yield* instances.get;
          const events: Array<string> = [];
          const scheduler = yield* startSshScheduler(events);
          events.length = 0;

          yield* writeInstanceFiles(root, [
            [
              "usine.yaml",
              usineYaml(`${sshWorker("build-1", 1)}${gatewaySshWorker("build-2", 1, TOKEN_ENV)}`),
            ],
          ]);
          const failure = yield* Effect.flip(instances.reload);
          assert(failure._tag === "ReloadPreflightError", failure._tag);
          assert.deepStrictEqual(failure.workers, [build2]);
          assert(failure.cause._tag === "WorkerCapabilityError", failure.cause._tag);
          assert.strictEqual(failure.cause.capability, "gateway");
          assert.strictEqual(
            failure.cause.message,
            'The gateway admin token for SSH worker "build-2" is missing: USINE_TEST_GATEWAY_TWO_TOKEN is not set in the orchestrator\'s environment. usine up reads only the variables that were set when it started. Set USINE_TEST_GATEWAY_TWO_TOKEN and restart usine up, or set admin_token_env to a variable that usine up already has.',
          );
          const refusal = reloadRefusal(failure);
          const matchesRefusal = Schema.is(ReloadPreflightRefusal)(refusal);
          assert(matchesRefusal);
          assert.deepStrictEqual(refusal.data.cause, {
            _tag: "WorkerCapabilityError",
            worker: build2,
            capability: "gateway",
            message: failure.cause.message,
          });
          assert.notInclude(events, "add build-2");
          assert(
            !events.some((event) => event.startsWith("build-2 x")),
            "no preflight without the token",
          );
          const currentInstance = yield* instances.get;
          assert.strictEqual(currentInstance, running);
          const currentWorkers = yield* scheduler.workers;
          assert.deepStrictEqual(currentWorkers, [build1]);
        }).pipe(Effect.scoped),
      ),
  );

  it.live("takes an added SSH Worker away from the executor again when its preflight fails", () =>
    withWorkers(sshWorker("build-1", 1), (root) =>
      Effect.gen(function* () {
        const instances = yield* CurrentInstance;
        const events: Array<string> = [];
        const scheduler = yield* startSshScheduler(events, {
          environment: { [TOKEN_ENV]: "admin-token" },
          failing: ["build-2"],
        });
        events.length = 0;

        yield* writeInstanceFiles(root, [
          [
            "usine.yaml",
            usineYaml(`${sshWorker("build-1", 1)}${gatewaySshWorker("build-2", 1, TOKEN_ENV)}`),
          ],
        ]);
        const failure = yield* Effect.flip(instances.reload);
        assert(failure._tag === "ReloadPreflightError", failure._tag);
        assert.include(failure.message, "less than 1.5 GiB per Attempt");
        assert.deepStrictEqual(events, [
          "add build-2",
          "build-2 x1: gpt-5.6-sol",
          "remove build-2",
        ]);
        const currentWorkers = yield* scheduler.workers;
        assert.deepStrictEqual(currentWorkers, [build1]);
      }).pipe(Effect.scoped),
    ),
  );

  it.live(
    "preflights an SSH Worker whose connection changed without pulling, then pulls the missing image",
    () =>
      withWorkers(sshWorker("build-1", 1), (root) =>
        Effect.gen(function* () {
          const instances = yield* CurrentInstance;
          const images: Array<PreflightImage | undefined> = [];
          const scheduler = yield* startSshScheduler([], {
            images,
            missingImage: ["build-1"],
          });
          assert.deepStrictEqual(images, ["pull"], "startup pulls the image");

          yield* writeInstanceFiles(root, [
            ["usine.yaml", usineYaml(sshWorker("build-1", 1, "usine@replacement-host"))],
          ]);
          const report = yield* instances.reload;
          assert.deepStrictEqual(report.workers.changed, [build1]);
          const agent = yield* developer;
          const lease = yield* scheduler.reserve(runOf(1), submission(agent, 1), Option.none());

          assert.strictEqual(lease.worker, build1);
          assert.deepStrictEqual(
            images,
            ["pull", "defer", "pull"],
            "the changed connection's preflight defers the image, and a later preflight pulls it",
          );
          yield* lease.release;
        }).pipe(Effect.scoped),
      ),
  );

  it.live("takes a removed SSH Worker away from the executor once its last Attempt ends", () =>
    withWorkers(
      `${sshWorker("build-1", 1)}${sshWorker("build-2", 1)}${sshWorker("build-3", 1)}`,
      (root) =>
        Effect.gen(function* () {
          const instances = yield* CurrentInstance;
          const events: Array<string> = [];
          const scheduler = yield* startSshScheduler(events);
          const agent = yield* developer;
          const onFirst = yield* scheduler.reserve(runOf(1), submission(agent, 1), Option.none());
          const onSecond = yield* scheduler.reserve(runOf(2), submission(agent, 2), Option.none());
          assert.deepStrictEqual([onFirst.worker, onSecond.worker], [build1, build2]);
          events.length = 0;

          yield* writeInstanceFiles(root, [["usine.yaml", usineYaml(sshWorker("build-1", 1))]]);
          const report = yield* instances.reload;
          assert.deepStrictEqual(report.workers.removed, [build2, build3]);
          assert.deepStrictEqual(events, ["remove build-3"], "build-3 runs no Attempt");
          yield* onSecond.release;
          assert.deepStrictEqual(events, ["remove build-3", "remove build-2"]);
        }).pipe(Effect.scoped),
    ),
  );

  it.live(
    "re-adds a draining SSH worker with a changed connection and retains its leased slots",
    () =>
      withWorkers(`${sshWorker("build-1", 1)}${sshWorker("build-2", 1)}`, (root) =>
        Effect.gen(function* () {
          const instances = yield* CurrentInstance;
          const events: Array<string> = [];
          const scheduler = yield* startSshScheduler(events);
          const agent = yield* developer;
          yield* scheduler.reserve(runOf(1), submission(agent, 1), Option.none());
          const onSecond = yield* scheduler.reserve(runOf(2), submission(agent, 2), Option.none());
          assert.strictEqual(onSecond.worker, build2);
          events.length = 0;

          yield* writeInstanceFiles(root, [["usine.yaml", usineYaml(sshWorker("build-1", 1))]]);
          yield* instances.reload;
          yield* writeInstanceFiles(root, [
            [
              "usine.yaml",
              usineYaml(
                `${sshWorker("build-1", 1)}${sshWorker("build-2", 1, "usine@replacement-host")}`,
              ),
            ],
          ]);
          yield* instances.reload;
          const currentWorkers = yield* scheduler.workers;
          assert.deepStrictEqual(currentWorkers, [build1, build2]);
          assert.deepStrictEqual(events, ["add build-2", "build-2 x1: gpt-5.6-sol"]);
          events.length = 0;
          yield* writeInstanceFiles(root, [
            ["usine.yaml", usineYaml(`${sshWorker("build-1", 1)}${sshWorker("build-2", 2)}`)],
          ]);
          yield* instances.reload;
          const next = yield* scheduler.reserve(runOf(3), submission(agent, 3), Option.none());
          assert.strictEqual(next.worker, build2);
          yield* next.release;
          yield* onSecond.release;
          assert.deepStrictEqual(events, ["add build-2", "build-2 x2: gpt-5.6-sol"]);
          const nextWorkers = yield* scheduler.workers;
          assert.deepStrictEqual(nextWorkers, [build1, build2]);
        }).pipe(Effect.scoped),
      ),
  );
});

describe("Worker status", () => {
  for (const { failure, refusal } of [
    {
      failure: "a harness login",
      refusal: (worker: WorkerName) =>
        WorkerCapabilityError.make({
          worker,
          capability: "harness-login",
          message: "Claude Code is not logged in",
          cause: HarnessUnavailableError.make({
            harness: Harness.make("claude"),
            capability: "login",
            message: "Claude Code is not logged in",
          }),
        }),
    },
    {
      failure: "a prerequisite",
      refusal: (worker: WorkerName) =>
        WorkerCapabilityError.make({
          worker,
          capability: "toolchain",
          message: "Claude Code doesn't run",
          cause: "claude: command not found",
        }),
    },
  ])
    it.live(
      `reports slots in use and the last preflight per harness, which a reload refused for ${failure} leaves as it was`,
      () =>
        withWorkers(localWorkers([["local", 2]]), (root) =>
          Effect.gen(function* () {
            const instances = yield* CurrentInstance;
            const { config, agents } = yield* instances.get;
            const executor = Layer.succeed(Executor)({
              kind: "local",
              recover: unused,
              isLive: unused,
              outcome: unused,
              prepare: unused,
              cancel: unused,
              intervene: unused,
              sweep: Effect.void,
              preflight: (worker, brains) =>
                brains.some(({ harness }) => harness === "claude")
                  ? Effect.fail(refusal(worker))
                  : Effect.succeed(fullPreflight),
            });
            const context = yield* Layer.build(
              stepExecutorLayer(
                config,
                agents.map(({ agent }) => agent.brain),
              ).pipe(
                Layer.provide(schedulerTestLayer),
                Layer.provide(executor),
                Layer.provide(testAppLayer),
              ),
            );
            const scheduler = Context.get(context, StepExecutor);
            const status = Context.get(context, WorkerStatus);
            const checks = Effect.map(status.preflights, (preflights) =>
              preflights.flatMap(({ worker, prerequisites, harnesses }) => [
                `${worker} ${Option.match(prerequisites, { onNone: () => "unchecked", onSome: ({ _tag }) => _tag })}`,
                ...harnesses.map(({ harness, check }) => `${worker} ${harness} ${check._tag}`),
              ]),
            );
            const preflightChecks = yield* checks;
            assert.deepStrictEqual(preflightChecks, ["local Passed", "local codex Passed"]);
            const currentSlots = yield* status.slots;
            assert.deepStrictEqual(currentSlots, [{ worker: local, capacity: 2, leased: 0 }]);

            const developerAgent = yield* developer;
            yield* scheduler.reserve(runOf(1), submission(developerAgent, 1), Option.none());
            const nextSlots = yield* status.slots;
            assert.deepStrictEqual(nextSlots, [{ worker: local, capacity: 2, leased: 1 }]);

            yield* writeInstanceFiles(root, [
              [
                "agents/reviewer.md",
                "---\nharness: claude\nmodel: claude-opus-4-1\neffort: high\n---\nReview the pull request.\n",
              ],
            ]);
            const refused = yield* Effect.flip(instances.reload);
            assert(refused._tag === "ReloadPreflightError", refused._tag);
            const currentPreflightChecks = yield* checks;
            assert.deepStrictEqual(currentPreflightChecks, ["local Passed", "local codex Passed"]);
            const second = yield* scheduler.reserve(
              runOf(2),
              submission(developerAgent, 2),
              Option.none(),
            );
            assert.strictEqual(second.worker, local, "the refused reload doesn't block the Worker");
          }).pipe(Effect.scoped),
        ),
    );

  it.live(
    "counts only the harnesses of the running agents, records a save's checks, and an on-demand preflight drops the others",
    () =>
      withInstance(
        [
          ...instanceFiles(localWorkers([["local", 1]])),
          [
            "agents/reviewer.md",
            "---\nharness: claude\nmodel: claude-opus-4-1\neffort: high\n---\nReview the pull request.\n",
          ],
        ],
        (root) =>
          Effect.gen(function* () {
            const instances = yield* CurrentInstance;
            const { config, agents } = yield* instances.get;
            const context = yield* Layer.build(
              stepExecutorLayer(
                config,
                agents.map(({ agent }) => agent.brain),
              ).pipe(
                Layer.provide(schedulerTestLayer),
                Layer.provide(
                  Layer.mock(Executor)({
                    kind: "local",
                    sweep: Effect.void,
                    preflight: () => Effect.succeed(fullPreflight),
                  }),
                ),
                Layer.provide(testAppLayer),
              ),
            );
            const status = Context.get(context, WorkerStatus);
            const harnesses = (preflight: WorkerPreflight) =>
              preflight.harnesses.map(({ harness }) => harness);
            const recorded = Effect.map(status.preflights, (preflights) =>
              preflights.map(harnesses),
            );
            const atStartup = yield* recorded;
            assert.deepStrictEqual(atStartup, [["claude", "codex"]]);

            const fileSystem = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            yield* fileSystem.remove(path.join(root, "agents/reviewer.md"));
            yield* instances.reload;
            const afterRemoval = yield* recorded;
            assert.deepStrictEqual(afterRemoval, [["codex"]]);

            const checked = yield* status.runPreflight(local);
            assert.deepStrictEqual(harnesses(checked), ["codex"]);
            const afterPreflight = yield* recorded;
            assert.deepStrictEqual(afterPreflight, [["codex"]]);

            // The save's checks end after the on-demand preflight.
            yield* Effect.sleep("10 millis");
            yield* writeInstanceFiles(root, [
              [
                "agents/builder.md",
                "---\nharness: opencode\nmodel: opencode-go/glm-5.3\neffort: low\n---\nBuild.\n",
              ],
            ]);
            yield* instances.reload;
            const checks = (yield* status.preflights).flatMap((preflight) => preflight.harnesses);
            assert.deepStrictEqual(
              checks.map(({ harness, check }) => `${harness} ${check._tag}`),
              ["codex Passed", "opencode Passed"],
            );
            assert.deepStrictEqual(
              checks[0]?.check,
              checked.harnesses[0]?.check,
              "the save checks only the new harness",
            );
          }).pipe(Effect.scoped),
      ),
  );

  for (const { filed, refusal } of [
    {
      filed: "the harness",
      refusal: (worker: WorkerName) =>
        WorkerCapabilityError.make({
          worker,
          capability: "harness-login",
          message: "Claude Code is not logged in",
          cause: HarnessUnavailableError.make({
            harness: Harness.make("claude"),
            capability: "login",
            message: "Claude Code is not logged in",
          }),
        }),
    },
    {
      filed: "the prerequisites",
      refusal: (worker: WorkerName) =>
        WorkerCapabilityError.make({
          worker,
          capability: "harness-login",
          message: "Claude Code is not logged in",
          cause: new Error("no anthropic key"),
        }),
    },
  ])
    it.effect(
      `checks a blocked worker again at once when a save removes the last agent of the harness that failed on it, with the failure filed under ${filed}`,
      () =>
        withInstance(
          [
            ...instanceFiles(
              localWorkers([
                ["local", 1],
                ["other", 1],
              ]),
            ),
            [
              "agents/reviewer.md",
              "---\nharness: claude\nmodel: claude-opus-4-1\neffort: high\n---\nReview the pull request.\n",
            ],
          ],
          (root) =>
            Effect.gen(function* () {
              const instances = yield* CurrentInstance;
              const { config, agents } = yield* instances.get;
              const context = yield* Layer.build(
                stepExecutorLayer(
                  config,
                  agents.map(({ agent }) => agent.brain),
                ).pipe(
                  Layer.provide(schedulerTestLayer),
                  Layer.provide(
                    Layer.mock(Executor)({
                      kind: "local",
                      sweep: Effect.void,
                      preflight: (worker, brains) =>
                        worker === local && brains.some(({ harness }) => harness === "claude")
                          ? Effect.fail(refusal(worker))
                          : Effect.succeed(fullPreflight),
                    }),
                  ),
                  Layer.provide(testAppLayer),
                ),
              );
              const status = Context.get(context, WorkerStatus);
              const atStartup = yield* status.unavailable;
              assert.deepStrictEqual(atStartup, [
                { worker: local, message: "Claude Code is not logged in" },
              ]);

              const fileSystem = yield* FileSystem.FileSystem;
              const path = yield* Path.Path;
              yield* fileSystem.remove(path.join(root, "agents/reviewer.md"));
              yield* instances.reload;
              // The test clock never advances, so no retry backoff elapses.
              yield* status.unavailable.pipe(
                Effect.repeat({ until: (unavailable) => unavailable.length === 0 }),
              );
              const localChecks = (yield* status.preflights)
                .filter(({ worker }) => worker === local)
                .flatMap(({ prerequisites, harnesses }) => [
                  Option.match(prerequisites, {
                    onNone: () => "unchecked",
                    onSome: ({ _tag }) => _tag,
                  }),
                  ...harnesses.map(({ harness, check }) => `${harness} ${check._tag}`),
                ]);
              assert.deepStrictEqual(localChecks, ["Passed", "codex Passed"]);
              const localSlots = (yield* status.slots).find(({ worker }) => worker === local);
              assert.strictEqual(localSlots?.capacity, 1);
            }).pipe(Effect.scoped),
        ),
    );
});

const cloudflareWorker = (name: string, url = "https://worker.example") => `  - name: ${name}
    kind: cloudflare
    worker_url: ${url}
    access_client_id_env: CF_CLIENT_ID
    access_client_secret_env: CF_CLIENT_SECRET
    image: usine
    instance_type: standard-4
`;

/**
 * Builds the scheduler over Cloudflare workers whose preflight records each checked URL and
 * fails for `https://typo.example`. For `https://slow.example`, preflight completes `slow.entered`
 * and fails once `slow.proceed` completes. Returns the registered addresses and the checked URLs.
 */
const cloudflareScheduler = Effect.gen(function* () {
  const instances = yield* CurrentInstance;
  const { config, agents } = yield* instances.get;
  const addresses = new Map<WorkerName, CloudflareWorkerAddress>();
  const checked: string[] = [];
  const slow = { entered: yield* Deferred.make<void>(), proceed: yield* Deferred.make<void>() };
  const context = yield* Layer.build(
    cloudflareStepExecutorLayer(
      config,
      agents.map(({ agent }) => agent.brain),
    ).pipe(
      Layer.provide(schedulerTestLayer),
      Layer.provide(
        Layer.mock(Executor)({
          kind: "cloudflare",
          preflight: (worker) =>
            Effect.gen(function* () {
              const address = addresses.get(worker);
              assert(address !== undefined, `worker ${worker} isn't registered`);
              checked.push(address.workerUrl.href);
              assert.strictEqual(Redacted.value(address.accessClientSecret), "secret");
              if (address.workerUrl.hostname === "slow.example") {
                yield* Deferred.succeed(slow.entered, undefined);
                yield* Deferred.await(slow.proceed);
              }
              if (["typo.example", "slow.example"].includes(address.workerUrl.hostname))
                return yield* WorkerCapabilityError.make({
                  worker,
                  capability: "machine",
                  message: "The Worker URL doesn't answer",
                  cause: address.workerUrl.href,
                });
              return fullPreflight;
            }),
        }),
      ),
      Layer.provide(
        Layer.succeed(CloudflareWorkers, {
          addWorker: (address) =>
            Effect.sync(() => {
              addresses.set(address.name, address);
            }),
          removeWorker: (worker) =>
            Effect.sync(() => {
              addresses.delete(worker);
            }),
        }),
      ),
      Layer.provide(testAppLayer),
      Layer.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({ CF_CLIENT_ID: "id", CF_CLIENT_SECRET: "secret" }),
        ),
      ),
    ),
  );
  return { scheduler: Context.get(context, StepExecutor), addresses, checked, slow };
});

it.live("applies Cloudflare connection revisions and re-adds removed workers", () =>
  withWorkers(cloudflareWorker("cf-one"), (root) =>
    Effect.gen(function* () {
      const instances = yield* CurrentInstance;
      const { scheduler, addresses, checked } = yield* cloudflareScheduler;
      yield* writeInstanceFiles(root, [
        [
          "usine.yaml",
          usineYaml(
            cloudflareWorker("cf-one") + cloudflareWorker("cf-two", "https://second.example"),
          ),
        ],
      ]);
      const added = yield* instances.reload;
      assert.deepStrictEqual(added.workers.added, [WorkerName.make("cf-two")]);
      yield* writeInstanceFiles(root, [
        [
          "usine.yaml",
          usineYaml(
            cloudflareWorker("cf-one", "https://changed.example") +
              cloudflareWorker("cf-two", "https://second.example"),
          ),
        ],
      ]);
      yield* instances.reload;
      assert.deepStrictEqual(checked, [
        "https://worker.example/",
        "https://second.example/",
        "https://changed.example/",
      ]);
      const currentWorkers = yield* scheduler.workers;
      assert.deepStrictEqual(currentWorkers, [
        WorkerName.make("cf-one"),
        WorkerName.make("cf-two"),
      ]);

      yield* writeInstanceFiles(root, [
        ["usine.yaml", usineYaml(cloudflareWorker("cf-two", "https://second.example"))],
      ]);
      yield* instances.reload;
      yield* writeInstanceFiles(root, [
        [
          "usine.yaml",
          usineYaml(
            cloudflareWorker("cf-one", "https://changed.example") +
              cloudflareWorker("cf-two", "https://second.example"),
          ),
        ],
      ]);
      yield* instances.reload;
      assert.strictEqual(
        addresses.get(WorkerName.make("cf-one"))?.workerUrl.href,
        "https://changed.example/",
      );
      yield* writeInstanceFiles(root, [
        [
          "usine.yaml",
          usineYaml(
            cloudflareWorker("cf-one") + cloudflareWorker("cf-two", "https://second.example"),
          ),
        ],
      ]);
      yield* instances.reload;
      assert.deepStrictEqual(checked, [
        "https://worker.example/",
        "https://second.example/",
        "https://changed.example/",
        "https://changed.example/",
        "https://worker.example/",
      ]);
    }).pipe(Effect.scoped),
  ),
);

it.live(
  "keeps the client of a reload-added Cloudflare worker whose last Attempt ends during a failed re-add",
  () =>
    withWorkers(cloudflareWorker("cf-one"), (root) =>
      Effect.gen(function* () {
        const instances = yield* CurrentInstance;
        const { scheduler, addresses, slow } = yield* cloudflareScheduler;
        const cfTwo = WorkerName.make("cf-two");
        const withCfTwo = (url: string, extra = "") =>
          usineYaml(cloudflareWorker("cf-one") + cloudflareWorker("cf-two", url) + extra);
        yield* writeInstanceFiles(root, [["usine.yaml", withCfTwo("https://second.example")]]);
        yield* instances.reload;
        const agent = yield* developer;
        const lease = yield* scheduler.reserve(runOf(1), submission(agent, 1), Option.some(cfTwo));
        assert.strictEqual(lease.worker, cfTwo);

        yield* writeInstanceFiles(root, [["usine.yaml", usineYaml(cloudflareWorker("cf-one"))]]);
        yield* instances.reload;
        const currentWorkers = yield* scheduler.workers;
        assert.deepStrictEqual(currentWorkers, [WorkerName.make("cf-one"), cfTwo]);

        // The re-add waits on cf-three's preflight while cf-two's last Attempt ends, then fails.
        yield* writeInstanceFiles(root, [
          [
            "usine.yaml",
            withCfTwo(
              "https://second.example",
              cloudflareWorker("cf-three", "https://slow.example"),
            ),
          ],
        ]);
        const readding = yield* Effect.forkChild(instances.reload.pipe(Effect.flip));
        yield* Deferred.await(slow.entered);
        yield* lease.release;
        const nextWorkers = yield* scheduler.workers;
        assert.deepStrictEqual(nextWorkers, [WorkerName.make("cf-one")]);
        yield* Deferred.succeed(slow.proceed, undefined);
        const refused = yield* Fiber.join(readding);
        assert(refused._tag === "ReloadPreflightError", refused._tag);
        assert.isFalse(addresses.has(WorkerName.make("cf-three")));
        assert.strictEqual(addresses.get(cfTwo)?.workerUrl.href, "https://second.example/");

        yield* writeInstanceFiles(root, [["usine.yaml", withCfTwo("https://changed.example")]]);
        yield* instances.reload;
        assert.strictEqual(addresses.get(cfTwo)?.workerUrl.href, "https://changed.example/");
      }).pipe(Effect.scoped),
    ),
);

it.live(
  "accepts an unavailable replacement connection and blocks new slots until a corrected revision passes preflight",
  () =>
    withWorkers(sshWorker("build-1", 1), (root) =>
      Effect.gen(function* () {
        const instances = yield* CurrentInstance;
        const environment: Record<string, string> = {};
        const scheduler = yield* startSshScheduler([], { environment });
        const agent = yield* developer;
        const running = yield* scheduler.reserve(runOf(1), submission(agent, 1), Option.none());
        yield* writeInstanceFiles(root, [
          ["usine.yaml", usineYaml(gatewaySshWorker("build-1", 2, TOKEN_ENV))],
        ]);
        yield* instances.reload;

        assert.strictEqual((yield* instances.get).config.workers[0]?.maxConcurrentAttempts, 2);
        const waiting = yield* scheduler
          .reserve(runOf(2), submission(agent, 2), Option.none())
          .pipe(Effect.forkChild);
        yield* assertWaiting(waiting, "failed connection preflight blocks new attempts");
        environment[TOKEN_ENV] = "admin-token";
        yield* writeInstanceFiles(root, [
          ["usine.yaml", usineYaml(gatewaySshWorker("build-1", 3, TOKEN_ENV))],
        ]);
        yield* instances.reload;
        const next = yield* Fiber.join(waiting);
        assert.strictEqual(next.worker, running.worker);
        yield* next.release;
        yield* running.release;
      }).pipe(Effect.scoped),
    ),
);
