// @module-tag timing
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { catalog } from "@usine/agents/harness";
import type { ConfigurationView } from "@usine/api/configuration";
import { Agent, AgentName } from "@usine/core/agent";
import { type BrainSpec, Harness, ModelId } from "@usine/core/agent/brain";
import { HarnessModels, HarnessUnavailableError } from "@usine/core/agent/capability";
import { ModelProviderId } from "@usine/core/agent/provider";
import { AttemptTask } from "@usine/core/attempt";
import { DedupKey, Event, EventId } from "@usine/core/event";
import { PermissionGrant, ProjectScope, RequestPermissions } from "@usine/core/access";
import { ProjectId } from "@usine/core/project";
import { InstanceDirectory } from "@usine/core/instance";
import { ItemKey } from "@usine/core/item";
import { LoopName } from "@usine/core/loop";
import { PluginName } from "@usine/core/plugin";
import { RepositoryName, RepositoryRevision } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { StepName } from "@usine/core/step";
import { type WorkerKind, WorkerName } from "@usine/core/worker";
import { Submission } from "@usine/engine/engine";
import { LoopControl } from "@usine/engine/loop-control";
import { RepositoryLabelProjectionReader } from "@usine/engine/repository-label-projection";
import { StepExecutor } from "@usine/engine/step-executor";
import { Executor, WorkerCapabilityError, fullPreflight } from "@usine/executor";
import {
  Context,
  DateTime,
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Logger,
  Option,
} from "effect";
import { CurrentInstance } from "../src/current-instance/current-instance.ts";
import { OperatorConfiguration } from "../src/operator/configuration/configuration.ts";
import { TriggerSources } from "../src/plugins/supervisor.ts";
import { stepExecutorLayer } from "../src/scheduler/scheduler.ts";
import { WorkerStatus } from "../src/worker-status.ts";
import { testAppLayer } from "./support/github-app.ts";
import { reloadableInstanceLayer, writeInstanceFiles } from "./support/instance-folder.ts";
import { cycleFailuresLayer, schedulerTestLayer, sourceReportsLayer } from "./support/sources.ts";
import { assertQueued, eventually, leaseOf } from "./support/leases.ts";
import { startupChecked } from "./support/startup-checks.ts";

const workerA = WorkerName.make("worker-a");
const workerB = WorkerName.make("worker-b");
const workerC = WorkerName.make("worker-c");

const unused = () => Effect.die("unused");

const instanceYaml = (
  workers: ReadonlyArray<{
    readonly name: string;
    readonly slots?: number;
    readonly paused?: boolean;
    /** The SSH destination. Without one, the worker is local. */
    readonly destination?: string;
  }>,
) => `version: 2
repos:
  - name: acme/app
projects:
  - id: app
    name: App
    repositories: [acme/app]
    lanes:
      - name: Ready
        sources: [{ label: ready }]
workers:
${workers
  .map(
    ({ name, slots = 1, paused = false, destination }) => `  - name: ${name}
    ${destination === undefined ? "kind: local" : `kind: ssh\n    destination: ${destination}\n    root: /srv/usine`}
    max_concurrent_attempts: ${slots}
    paused: ${String(paused)}`,
  )
  .join("\n")}
`;

const agentMd = (
  harness: string,
  model: string,
  workers?: ReadonlyArray<string>,
  decision?: string,
) => `---
harness: ${harness}
model: ${model}
effort: medium
${decision === undefined ? "" : `decision: { model: ${decision}, effort: low }\n`}${workers === undefined ? "" : `workers: [${workers.join(", ")}]\n`}---
Work on the task.
`;

const loopMd = (agent: string, workers?: ReadonlyArray<string>) => `---
trigger:
  on: github.issue
  if: "true"
agent: ${agent}
step: run
${workers === undefined ? "" : `workers: [${workers.join(", ")}]\n`}---
Work on #{{ item.number }}.
`;

const submissionOf = (agent: Agent, second: number, loop: string) =>
  Submission.make({
    source: Option.some(PluginName.make("github")),
    event: Event.make({
      id: EventId.make(`event-${second}`),
      dedupKey: DedupKey.make(`dedup-${second}`),
      payload: {},
      receivedAt: DateTime.makeUnsafe(`2026-10-19T08:00:${String(second).padStart(2, "0")}Z`),
    }),
    itemKey: ItemKey.make(`acme/app#${second}`),
    loop: LoopName.make(loop),
    step: StepName.make("run"),
    approval: "none",
    repository: RepositoryName.make("acme/app"),
    revision: RepositoryRevision.make("HEAD"),
    task: AttemptTask.make(`Task ${second}.`),
    agent,
  });

const withFixture = <A, E, R>(
  files: ReadonlyArray<readonly [string, string]>,
  options: {
    readonly failHarnessOn?: ReadonlyMap<WorkerName, ReadonlySet<string>>;
    readonly offers?: ReadonlyMap<WorkerName, ReadonlyArray<HarnessModels>>;
    readonly kind?: WorkerKind;
    /** Runs before the scheduler reads the labels that give a Run its lane. */
    readonly beforeLabels?: Effect.Effect<void>;
  },
  use: (fixture: {
    readonly root: InstanceDirectory;
    readonly steps: StepExecutor["Service"];
    readonly status: WorkerStatus["Service"];
    readonly instances: CurrentInstance["Service"];
    readonly checks: Array<string>;
    /** The decision models of each preflight that has any. */
    readonly decided: Array<string>;
    /** Returns the Agent `name` of the running instance. */
    readonly agentOf: (name: string) => Effect.Effect<Agent>;
    readonly readConfig: Effect.Effect<ConfigurationView>;
  }) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "usine-worker-targeting-" });
    const root = InstanceDirectory.make(dir);
    yield* writeInstanceFiles(root, files);
    const checks: Array<string> = [];
    const decided: Array<string> = [];
    const sources = Layer.effect(
      TriggerSources,
      Effect.map(TriggerSources, (service) => ({
        ...service,
        labels: (...args: Parameters<typeof service.labels>) =>
          Effect.andThen(options.beforeLabels ?? Effect.void, service.labels(...args)),
      })),
    ).pipe(Layer.provideMerge(schedulerTestLayer));
    const executor = Layer.succeed(Executor)({
      kind: options.kind ?? "local",
      recover: unused,
      isLive: unused,
      outcome: unused,
      maxReattachMinutes: unused,
      prepare: unused,
      cancel: unused,
      intervene: unused,
      sweep: Effect.void,
      preflight: (worker, brains, _slots, _image, decisions = []) =>
        Effect.gen(function* () {
          checks.push(
            `${worker}: ${brains.map(({ harness, model }) => `${harness}/${model}`).join(",")}`,
          );
          if (decisions.length > 0)
            decided.push(`${worker}: ${decisions.map(({ model }) => model).join(",")}`);
          const blockedHarnesses = options.failHarnessOn?.get(worker);
          for (const brain of brains) {
            if (blockedHarnesses?.has(brain.harness) === true) {
              const cause = HarnessUnavailableError.make({
                harness: brain.harness,
                capability: "login",
                message: `${brain.harness} is not logged in on ${worker}`,
              });
              return yield* WorkerCapabilityError.make({
                worker,
                capability: "harness-login",
                message: cause.message,
                cause,
              });
            }
          }
          const asked = [...brains, ...decisions];
          const models = (options.offers?.get(worker) ?? []).filter(({ harness, provider }) =>
            asked.some(
              (brain: BrainSpec) =>
                brain.harness === harness &&
                Option.exists(catalog.modelProvider(brain), ({ id }) => id === provider),
            ),
          );
          return { ...fullPreflight, models };
        }),
    });

    return yield* Effect.gen(function* () {
      const instances = yield* CurrentInstance;
      const { config, agents } = yield* instances.get;
      const built = yield* Layer.build(
        stepExecutorLayer(
          config,
          agents.map(({ agent }) => agent.brain),
        ).pipe(Layer.provide(sources), Layer.provide(executor), Layer.provide(testAppLayer)),
      ).pipe(Effect.flatMap(startupChecked));
      const steps = Context.get(built, StepExecutor);
      const status = Context.get(built, WorkerStatus);
      const operatorConfig = yield* Layer.build(
        OperatorConfiguration.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(LoopControl)({
                awaitUnpaused: unused,
                isPaused: unused,
                pause: unused,
                unpause: unused,
                states: Effect.succeed([]),
              }),
              Layer.succeed(RepositoryLabelProjectionReader)({ get: () => Effect.succeedNone }),
              Layer.merge(sourceReportsLayer(), cycleFailuresLayer({ poll: Effect.succeedNone })),
              Layer.succeed(WorkerStatus)(status),
            ),
          ),
        ),
      );
      return yield* use({
        root,
        steps,
        status,
        instances,
        checks,
        decided,
        agentOf: (name) =>
          Effect.map(instances.get, ({ agents: loaded }) => {
            const found = loaded.find((entry) => entry.name === name);
            assert(found !== undefined, `the instance has the agent ${name}`);
            return found.agent;
          }),
        readConfig: instances.get.pipe(
          Effect.flatMap(Context.get(operatorConfig, OperatorConfiguration).view),
          Effect.orDie,
        ),
      });
    }).pipe(Effect.provide(reloadableInstanceLayer(root)));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

describe("per-worker preflight rosters and reloads", () => {
  it.live(
    "preflights each worker with only its eligible brains and passes a worker with zero eligible brains",
    () =>
      withFixture(
        [
          [
            "usine.yaml",
            instanceYaml([{ name: "worker-a" }, { name: "worker-b" }, { name: "worker-c" }]),
          ],
          ["agents/alpha.md", agentMd("claude", "claude-sonnet-4-6", ["worker-a"])],
          ["agents/beta.md", agentMd("codex", "gpt-5", ["worker-b"])],
          ["projects/app/loops/a.md", loopMd("alpha")],
          ["projects/app/loops/b.md", loopMd("beta")],
        ],
        {
          // worker-b cannot run claude and worker-c cannot run either harness — neither must fail!
          failHarnessOn: new Map([
            [workerB, new Set(["claude"])],
            [workerC, new Set(["claude", "codex"])],
          ]),
        },
        ({ checks, status }) =>
          Effect.gen(function* () {
            assert.sameMembers(checks, [
              "worker-a: claude/claude-sonnet-4-6",
              "worker-b: codex/gpt-5",
              "worker-c: ",
            ]);
            const unavailable = yield* status.unavailable;
            assert.deepStrictEqual(unavailable, []);
          }),
      ),
  );

  it.live(
    "preflights only the worker gaining a brain on reload, and unblocks a worker when a failing harness is targeted away",
    () =>
      withFixture(
        [
          ["usine.yaml", instanceYaml([{ name: "worker-a" }, { name: "worker-b" }])],
          ["agents/alpha.md", agentMd("claude", "claude-sonnet-4-6")],
          ["agents/beta.md", agentMd("codex", "gpt-5", ["worker-b"])],
          ["projects/app/loops/a.md", loopMd("alpha")],
          ["projects/app/loops/b.md", loopMd("beta")],
        ],
        {
          failHarnessOn: new Map([[workerB, new Set(["claude"])]]),
        },
        ({ checks, status, instances, root }) =>
          Effect.gen(function* () {
            // At startup, alpha is untargeted so worker-b fails claude preflight.
            const startupUnavailable = yield* status.unavailable;
            assert.deepStrictEqual(
              startupUnavailable.map(({ worker }) => worker),
              [workerB],
            );

            // Restrict alpha to worker-a: worker-b's roster drops claude, so it re-preflights immediately and unblocks!
            checks.length = 0;
            yield* writeInstanceFiles(root, [
              ["agents/alpha.md", agentMd("claude", "claude-sonnet-4-6", ["worker-a"])],
            ]);
            yield* instances.reload;
            yield* eventually(status.unavailable, (list) => list.length === 0);
            assert.include(checks, "worker-b: codex/gpt-5");

            // Expanding beta to worker-a preflights only worker-a for beta's brain.
            checks.length = 0;
            yield* writeInstanceFiles(root, [
              ["agents/beta.md", agentMd("codex", "gpt-5", ["worker-a", "worker-b"])],
            ]);
            yield* instances.reload;
            assert.deepStrictEqual(checks, ["worker-a: codex/gpt-5"]);

            // Expanding alpha back to worker-b refuses reload because worker-b lacks claude.
            checks.length = 0;
            yield* writeInstanceFiles(root, [
              ["agents/alpha.md", agentMd("claude", "claude-sonnet-4-6", ["worker-a", "worker-b"])],
            ]);
            const refused = yield* instances.reload.pipe(Effect.flip);
            assert.strictEqual(refused._tag, "ReloadPreflightError");
            assert.deepStrictEqual(checks, ["worker-b: claude/claude-sonnet-4-6"]);
          }),
      ),
  );

  it.live("gives each worker's checks and status the roster that loops alone narrow", () =>
    withFixture(
      [
        [
          "usine.yaml",
          instanceYaml([
            { name: "worker-a", destination: "a.example" },
            { name: "worker-b", destination: "b.example" },
          ]),
        ],
        ["agents/alpha.md", agentMd("claude", "claude-sonnet-4-6")],
        ["agents/beta.md", agentMd("codex", "gpt-5")],
        ["projects/app/loops/a.md", loopMd("alpha", ["worker-a"])],
        ["projects/app/loops/b.md", loopMd("beta", ["worker-b"])],
      ],
      { kind: "ssh" },
      ({ checks, status, instances, root }) =>
        Effect.gen(function* () {
          assert.sameMembers(checks, [
            "worker-a: claude/claude-sonnet-4-6",
            "worker-b: codex/gpt-5",
          ]);
          const reported = (yield* status.preflights).map(
            ({ worker, harnesses }) =>
              `${worker}: ${harnesses.map(({ harness }) => harness).join(",")}`,
          );
          assert.sameMembers(reported, ["worker-a: claude", "worker-b: codex"]);

          checks.length = 0;
          yield* status.runPreflight(workerB);
          assert.deepStrictEqual(checks, ["worker-b: codex/gpt-5"]);

          checks.length = 0;
          yield* writeInstanceFiles(root, [
            [
              "usine.yaml",
              instanceYaml([
                { name: "worker-a", destination: "a.example" },
                { name: "worker-b", destination: "moved.example" },
              ]),
            ],
          ]);
          yield* instances.reload;
          assert.deepStrictEqual(checks, ["worker-b: codex/gpt-5"]);
        }),
    ),
  );

  it.live("reads a new decision model's list only on the workers of its agent", () =>
    withFixture(
      [
        ["usine.yaml", instanceYaml([{ name: "worker-a" }, { name: "worker-b" }])],
        ["agents/alpha.md", agentMd("claude", "claude-sonnet-4-6", ["worker-a"])],
        ["agents/beta.md", agentMd("opencode", "opencode-go/glm-5.3", ["worker-b"])],
        ["projects/app/loops/a.md", loopMd("alpha")],
        ["projects/app/loops/b.md", loopMd("beta")],
      ],
      {},
      ({ decided, instances, root }) =>
        Effect.gen(function* () {
          yield* writeInstanceFiles(root, [
            [
              "agents/beta.md",
              agentMd("opencode", "opencode-go/glm-5.3", ["worker-b"], "openai/gpt-5"),
            ],
          ]);
          yield* instances.reload;
          assert.deepStrictEqual(decided, ["worker-b: openai/gpt-5"]);
        }),
    ),
  );
});

describe("scheduler worker targeting", () => {
  it.live(
    "routes agent-targeted, loop-targeted, and intersected runs to their eligible workers without blocking other runs",
    () =>
      withFixture(
        [
          [
            "usine.yaml",
            instanceYaml([{ name: "worker-a" }, { name: "worker-b" }, { name: "worker-c" }]),
          ],
          ["agents/on-b.md", agentMd("codex", "gpt-5", ["worker-b"])],
          ["agents/on-bc.md", agentMd("codex", "gpt-5", ["worker-b", "worker-c"])],
          ["agents/any.md", agentMd("codex", "gpt-5")],
          ["projects/app/loops/agent-targeted.md", loopMd("on-b")],
          ["projects/app/loops/loop-targeted.md", loopMd("any", ["worker-c"])],
          ["projects/app/loops/intersected.md", loopMd("on-bc", ["worker-a", "worker-c"])],
        ],
        {},
        ({ steps, status, agentOf }) =>
          Effect.gen(function* () {
            const onB = yield* agentOf("on-b");
            const onBC = yield* agentOf("on-bc");
            const any = yield* agentOf("any");

            // Agent targets worker-b even though worker-a is declared first and free.
            const leaseB = yield* steps.reserve(
              RunId.make("run-b1"),
              submissionOf(onB, 1, "app/agent-targeted"),
              Option.none(),
            );
            assert.strictEqual(leaseB.worker, workerB);

            // Second run targeting worker-b waits even though worker-a and worker-c are free.
            const waitingB = yield* Effect.forkChild(
              steps.reserve(
                RunId.make("run-b2"),
                submissionOf(onB, 2, "app/agent-targeted"),
                Option.none(),
              ),
            );
            yield* assertQueued(
              status,
              RunId.make("run-b2"),
              waitingB,
              "worker-b is full and run-b2 only targets worker-b",
            );

            // Intersected loop (agent: [worker-b, worker-c], loop: [worker-a, worker-c]) picks worker-c immediately!
            const leaseC = yield* steps.reserve(
              RunId.make("run-c1"),
              submissionOf(onBC, 3, "app/intersected"),
              Option.none(),
            );
            assert.strictEqual(leaseC.worker, workerC);

            // Loop-targeted run on worker-c queues behind worker-c with ahead=0 (run-b2 targets worker-b, not worker-c).
            const waitingC = yield* Effect.forkChild(
              steps.reserve(
                RunId.make("run-c2"),
                submissionOf(any, 4, "app/loop-targeted"),
                Option.none(),
              ),
            );
            yield* assertQueued(status, RunId.make("run-c2"), waitingC, "worker-c is full");
            const thirdB = yield* Effect.forkChild(
              steps.reserve(
                RunId.make("run-b3"),
                submissionOf(onB, 5, "app/agent-targeted"),
                Option.none(),
              ),
            );
            yield* assertQueued(status, RunId.make("run-b3"), thirdB, "worker-b is full");
            // Only worker-b counts for run-b3, although no Run waits for worker-a.
            const queue = yield* status.queue;
            assert.deepStrictEqual(
              queue.map(({ runId, ahead }) => [runId, ahead]),
              [
                [RunId.make("run-b2"), 0],
                [RunId.make("run-c2"), 0],
                [RunId.make("run-b3"), 1],
              ],
            );
            yield* Fiber.interrupt(thirdB);

            // Release worker-b -> waitingB starts on worker-b; release worker-c -> waitingC starts on worker-c.
            yield* leaseB.release;
            const nextB = yield* leaseOf(waitingB);
            assert.strictEqual(nextB.worker, workerB);
            yield* leaseC.release;
            const nextC = yield* leaseOf(waitingC);
            assert.strictEqual(nextC.worker, workerC);
          }),
      ),
  );

  it.live(
    "keeps reattaches separate from targetWorkers: targeted runs respect paused and log a targeted warning, while reattaches bypass paused",
    () =>
      withFixture(
        [
          ["usine.yaml", instanceYaml([{ name: "worker-a", paused: true }, { name: "worker-b" }])],
          ["agents/on-a.md", agentMd("codex", "gpt-5", ["worker-a"])],
          ["projects/app/loops/only-a.md", loopMd("on-a")],
        ],
        {},
        ({ steps, status, agentOf }) =>
          Effect.gen(function* () {
            const lines: Array<ReadonlyArray<unknown>> = [];
            const logger = Logger.make<unknown, void>(({ message }) => {
              lines.push(Array.isArray(message) ? message : [message]);
            });
            const agent = yield* agentOf("on-a");

            // Normal targeted run targeting paused worker-a waits (does NOT bypass pause or spill to worker-b).
            const targeted = yield* Effect.forkChild(
              steps
                .reserve(
                  RunId.make("run-targeted"),
                  submissionOf(agent, 1, "app/only-a"),
                  Option.none(),
                )
                .pipe(Effect.withLogger(logger)),
            );
            yield* assertQueued(
              status,
              RunId.make("run-targeted"),
              targeted,
              "worker-a is paused and worker-b is not targeted",
            );

            const warnings = lines.filter(
              ([msg]) =>
                msg ===
                "Run waits for a worker slot, and none of its targeted Workers takes new Attempts: each one is paused in usine.yaml or unavailable; it waits until a reload resumes a Worker or a preflight passes",
            );
            assert.lengthOf(warnings, 1);

            // Reattaching attempt on paused worker-a STILL bypasses paused and leases worker-a immediately.
            const reattached = yield* steps.reserve(
              RunId.make("run-reattach"),
              submissionOf(agent, 2, "app/only-a"),
              Option.some(workerA),
            );
            assert.strictEqual(reattached.worker, workerA);
            yield* reattached.release;
            yield* Fiber.interrupt(targeted);
          }),
      ),
  );

  it.live(
    "refreshes queued reservations' targetWorkers on live reload when retargeted or narrowed",
    () =>
      withFixture(
        [
          ["usine.yaml", instanceYaml([{ name: "worker-a", paused: true }, { name: "worker-b" }])],
          ["agents/mover.md", agentMd("codex", "gpt-5", ["worker-a"])],
          ["agents/narrow.md", agentMd("codex", "gpt-5")],
          ["projects/app/loops/move.md", loopMd("mover")],
          ["projects/app/loops/narrow.md", loopMd("narrow")],
        ],
        {},
        ({ steps, status, instances, root, agentOf }) =>
          Effect.gen(function* () {
            const mover = yield* agentOf("mover");
            const narrow = yield* agentOf("narrow");

            // Case 1: queued run waiting on paused worker-a is retargeted to worker-b on reload ->
            // dispatches immediately onto worker-b instead of stalling.
            const retargeted = yield* Effect.forkChild(
              steps.reserve(
                RunId.make("run-retarget"),
                submissionOf(mover, 1, "app/move"),
                Option.none(),
              ),
            );
            yield* assertQueued(
              status,
              RunId.make("run-retarget"),
              retargeted,
              "worker-a is paused and mover targets worker-a",
            );

            yield* writeInstanceFiles(root, [
              ["agents/mover.md", agentMd("codex", "gpt-5", ["worker-b"])],
            ]);
            yield* instances.reload;
            const movedLease = yield* leaseOf(retargeted);
            assert.strictEqual(movedLease.worker, workerB);
            yield* movedLease.release;

            // Case 2: queued untargeted run waiting while both workers are busy is narrowed to
            // [worker-a] on reload -> freeing worker-b must NOT dispatch it onto worker-b; freeing
            // worker-a dispatches it onto worker-a.
            yield* writeInstanceFiles(root, [
              ["usine.yaml", instanceYaml([{ name: "worker-a" }, { name: "worker-b" }])],
            ]);
            yield* instances.reload;

            const busyA = yield* steps.reserve(
              RunId.make("run-busy-a"),
              submissionOf(narrow, 2, "app/narrow"),
              Option.none(),
            );
            const busyB = yield* steps.reserve(
              RunId.make("run-busy-b"),
              submissionOf(narrow, 3, "app/narrow"),
              Option.none(),
            );
            assert.sameMembers([busyA.worker, busyB.worker], [workerA, workerB]);
            const leaseA = busyA.worker === workerA ? busyA : busyB;
            const leaseB = busyA.worker === workerB ? busyA : busyB;

            const narrowed = yield* Effect.forkChild(
              steps.reserve(
                RunId.make("run-narrow"),
                submissionOf(narrow, 4, "app/narrow"),
                Option.none(),
              ),
            );
            yield* assertQueued(
              status,
              RunId.make("run-narrow"),
              narrowed,
              "both workers are busy",
            );

            yield* writeInstanceFiles(root, [
              ["projects/app/loops/narrow.md", loopMd("narrow", ["worker-a"])],
            ]);
            yield* instances.reload;

            yield* leaseB.release;
            yield* assertQueued(
              status,
              RunId.make("run-narrow"),
              narrowed,
              "reload narrowed app/narrow to worker-a, so freeing worker-b must not dispatch it there",
            );

            yield* leaseA.release;
            const narrowedLease = yield* leaseOf(narrowed);
            assert.strictEqual(narrowedLease.worker, workerA);
            yield* narrowedLease.release;
          }),
      ),
  );

  it.live.each([
    { alpha: "targets worker-a", workers: ["worker-a"], loop: undefined },
    { alpha: "is checked only on worker-a", workers: undefined, loop: undefined },
    {
      alpha: "is checked only on worker-a, while the loop targets both workers",
      workers: undefined,
      loop: ["worker-a", "worker-b"],
    },
  ])(
    "keeps a queued Run where its own agent runs when its loop changes agent and alpha $alpha",
    ({ workers, loop }) =>
      withFixture(
        [
          [
            "usine.yaml",
            instanceYaml([
              { name: "worker-a", paused: true },
              { name: "worker-b", paused: true },
            ]),
          ],
          ["agents/alpha.md", agentMd("claude", "claude-sonnet-4-6", workers)],
          ["agents/beta.md", agentMd("codex", "gpt-5", ["worker-b"])],
          ["projects/app/loops/keep.md", loopMd("alpha", ["worker-a"])],
          ["projects/app/loops/move.md", loopMd("alpha", loop)],
        ],
        {},
        ({ steps, status, instances, root, agentOf, checks }) =>
          Effect.gen(function* () {
            const alpha = yield* agentOf("alpha");
            const runId = RunId.make("run-alpha");
            const waiting = yield* Effect.forkChild(
              steps.reserve(runId, submissionOf(alpha, 1, "app/move"), Option.none()),
            );
            yield* assertQueued(status, runId, waiting, "both workers are paused");

            yield* writeInstanceFiles(root, [
              [
                "usine.yaml",
                instanceYaml([{ name: "worker-a", paused: true }, { name: "worker-b" }]),
              ],
              ["projects/app/loops/move.md", loopMd("beta", loop)],
            ]);
            yield* instances.reload;
            // worker-b now takes Runs of beta, but nothing requires claude there anymore.
            checks.length = 0;
            yield* status.runPreflight(workerB);
            assert.deepStrictEqual(checks, ["worker-b: codex/gpt-5"]);
            yield* assertQueued(status, runId, waiting, "worker-b runs only beta's brain");

            yield* writeInstanceFiles(root, [
              ["usine.yaml", instanceYaml([{ name: "worker-a" }, { name: "worker-b" }])],
            ]);
            yield* instances.reload;
            const lease = yield* leaseOf(waiting);
            assert.strictEqual(lease.worker, workerA);
          }),
      ),
  );

  it.live("routes a Run by the targets of a reload that ends while the Run is being queued", () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      yield* withFixture(
        [
          ["usine.yaml", instanceYaml([{ name: "worker-a" }, { name: "worker-b" }])],
          ["agents/dev.md", agentMd("codex", "gpt-5")],
          ["projects/app/loops/start.md", loopMd("dev")],
        ],
        {
          beforeLabels: Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
          ),
        },
        ({ steps, instances, root, agentOf }) =>
          Effect.gen(function* () {
            const dev = yield* agentOf("dev");
            const reserving = yield* Effect.forkChild(
              steps.reserve(
                RunId.make("run-start"),
                submissionOf(dev, 1, "app/start"),
                Option.none(),
              ),
            );
            yield* Deferred.await(entered);
            yield* writeInstanceFiles(root, [
              ["projects/app/loops/start.md", loopMd("dev", ["worker-b"])],
            ]);
            yield* instances.reload;
            yield* Deferred.succeed(release, undefined);
            const lease = yield* leaseOf(reserving);
            assert.strictEqual(lease.worker, workerB);
          }),
      );
    }),
  );

  it.live("keeps the worker targets of a submitted agent that the instance no longer has", () =>
    withFixture(
      [
        ["usine.yaml", instanceYaml([{ name: "worker-a" }, { name: "worker-b" }])],
        // `other` runs the same brain on both workers, so only the removed agent's targets differ.
        ["agents/other.md", agentMd("codex", "gpt-5")],
        ["agents/removed.md", agentMd("codex", "gpt-5", ["worker-b"])],
        ["projects/app/loops/start.md", loopMd("other")],
      ],
      {},
      ({ steps, instances, root, agentOf }) =>
        Effect.gen(function* () {
          const removed = yield* agentOf("removed");
          const fs = yield* FileSystem.FileSystem;
          yield* fs.remove(`${root}/agents/removed.md`);
          yield* instances.reload;
          const lease = yield* steps.reserve(
            RunId.make("run-removed"),
            submissionOf(removed, 1, "app/start"),
            Option.none(),
          );
          assert.strictEqual(lease.worker, workerB);
        }),
    ),
  );
});

describe("scoped agent model warnings", () => {
  it.live("checks an agent's model warnings only against its eligible workers", () =>
    withFixture(
      [
        ["usine.yaml", instanceYaml([{ name: "worker-a" }, { name: "worker-b" }])],
        ["agents/on-a.md", agentMd("claude", "claude-only-on-a", ["worker-a"])],
        ["agents/on-b.md", agentMd("claude", "claude-only-on-a", ["worker-b"])],
        ["agents/loop-on-b.md", agentMd("claude", "claude-only-on-a")],
        ["projects/app/loops/a.md", loopMd("on-a")],
        ["projects/app/loops/b.md", loopMd("on-b")],
        ["projects/app/loops/only-b.md", loopMd("loop-on-b", ["worker-b"])],
      ],
      {
        offers: new Map([
          [
            workerA,
            [
              HarnessModels.make({
                harness: Harness.make("claude"),
                provider: ModelProviderId.make("anthropic"),
                models: [ModelId.make("claude-only-on-a")],
              }),
            ],
          ],
          [
            workerB,
            [
              HarnessModels.make({
                harness: Harness.make("claude"),
                provider: ModelProviderId.make("anthropic"),
                models: [ModelId.make("claude-other")],
              }),
            ],
          ],
        ]),
      },
      ({ readConfig }) =>
        Effect.gen(function* () {
          const view = yield* readConfig;
          const byName = new Map(view.agents.map((agent) => [agent.name, agent]));
          const onA = AgentName.make("on-a");
          const onB = AgentName.make("on-b");
          // on-a targets worker-a which offers claude-only-on-a -> no warning!
          assert.deepStrictEqual(byName.get(onA)?.modelWarnings, []);
          assert.deepStrictEqual(byName.get(onA)?.workers, [workerA]);
          // on-b targets worker-b which does NOT offer claude-only-on-a -> warns naming worker-b only!
          assert.deepStrictEqual(
            byName.get(onB)?.modelWarnings.map(({ data }) => data.workers),
            ["worker-b"],
          );
          assert.deepStrictEqual(byName.get(onB)?.workers, [workerB]);
          // The loop alone keeps loop-on-b away from worker-a, which offers the model.
          assert.deepStrictEqual(
            byName.get(AgentName.make("loop-on-b"))?.modelWarnings.map(({ data }) => data.workers),
            ["worker-b"],
          );

          const member = yield* readConfig.pipe(
            Effect.provideService(RequestPermissions, [
              PermissionGrant.make({
                permission: "read",
                scope: ProjectScope.make({ project: ProjectId.make("app") }),
              }),
            ]),
          );
          // Only an instance admin sees the names of workers.
          assert.lengthOf(member.loops, 3);
          assert.isTrue(
            [...member.loops, ...member.agents].every(({ workers }) => workers === null),
          );
          assert.isTrue(member.agents.every(({ modelWarnings }) => modelWarnings.length === 0));
        }),
    ),
  );
});
