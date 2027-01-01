import { NodeServices } from "@effect/platform-node";
import { assert } from "@effect/vitest";
import { catalog } from "@usine/agents/harness";
import type { ConfigurationView } from "@usine/api/configuration";
import { Agent } from "@usine/core/agent";
import { type BrainSpec } from "@usine/core/agent/brain";
import { HarnessModels, HarnessUnavailableError } from "@usine/core/agent/capability";
import { AttemptTask } from "@usine/core/attempt";
import { DedupKey, Event, EventId } from "@usine/core/event";
import { InstanceDirectory } from "@usine/core/instance";
import { ItemKey } from "@usine/core/item";
import { LoopName } from "@usine/core/loop";
import { PluginName } from "@usine/core/plugin";
import { RepositoryName, RepositoryRevision } from "@usine/core/repository";
import { StepName } from "@usine/core/step";
import { type WorkerKind, WorkerName } from "@usine/core/worker";
import { CredentialHolders, Submission } from "@usine/engine/engine";
import { LoopControl } from "@usine/engine/loop-control";
import { RepositoryLabelProjectionReader } from "@usine/engine/repository-label-projection";
import { StepExecutor } from "@usine/engine/step-executor";
import { Executor, WorkerCapabilityError, fullPreflight } from "@usine/executor";
import { Context, DateTime, Effect, FileSystem, Layer, Option } from "effect";
import { CurrentInstance } from "../../src/current-instance/current-instance.ts";
import { OperatorConfiguration } from "../../src/operator/configuration/configuration.ts";
import { TriggerSources } from "../../src/plugins/supervisor.ts";
import { stepExecutorLayer } from "../../src/scheduler/scheduler.ts";
import { runSettings } from "../../src/trigger-submission.ts";
import { WorkerStatus } from "../../src/worker-status.ts";
import { testAppLayer } from "./github-app.ts";
import { reloadableInstanceLayer, writeInstanceFiles } from "./instance-folder.ts";
import { cycleFailuresLayer, schedulerTestLayer, sourceReportsLayer } from "./sources.ts";
import { startupChecked } from "./startup-checks.ts";

export const workerA = WorkerName.make("worker-a");
export const workerB = WorkerName.make("worker-b");
export const workerC = WorkerName.make("worker-c");

const unused = () => Effect.die("unused");

export const instanceYaml = (
  workers: ReadonlyArray<{
    readonly name: string;
    readonly slots?: number;
    readonly paused?: boolean;
    /** The SSH destination. Without one, the worker is local. */
    readonly destination?: string;
    /** The provider slot of the SSH worker's gateway. Without one, the worker has no gateway. */
    readonly gateway?: string;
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
    ({ name, slots = 1, paused = false, destination, gateway }) => `  - name: ${name}
    ${destination === undefined ? "kind: local" : `kind: ssh\n    destination: ${destination}\n    root: /srv/usine`}
    max_concurrent_attempts: ${slots}
    paused: ${String(paused)}${
      gateway === undefined
        ? ""
        : `
    gateway:
      domain: gw.internal
      destination: usine-gateway
      admin_token_env: USINE_GATEWAY_ADMIN_TOKEN
      llm_providers: [${gateway}]`
    }`,
  )
  .join("\n")}
`;

export const agentMd = (
  harness: string,
  model: string,
  workers?: ReadonlyArray<string>,
  decision?: string,
) => `---
harness: ${harness}
model: ${model}
options: { effort: medium }
${decision === undefined ? "" : `decision: { model: ${decision}, options: { effort: low } }\n`}${workers === undefined ? "" : `workers: [${workers.join(", ")}]\n`}---
Work on the task.
`;

export const loopMd = (agent: string, workers?: ReadonlyArray<string>) => `---
trigger:
  on: github.issue
  if: "true"
agent: ${agent}
step: run
${workers === undefined ? "" : `workers: [${workers.join(", ")}]\n`}---
Work on #{{ item.number }}.
`;

export const submissionOf = (agent: Agent, second: number, loop: string) =>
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

/**
 * Runs `use` with the scheduler and the operator view of an instance that has `files`, on a fake
 * executor that records its preflights.
 */
export const withFixture = <A, E, R>(
  files: ReadonlyArray<readonly [string, string]>,
  options: {
    readonly failHarnessOn?: ReadonlyMap<WorkerName, ReadonlySet<string>>;
    readonly offers?: ReadonlyMap<WorkerName, ReadonlyArray<HarnessModels>>;
    readonly kind?: WorkerKind;
    /** Runs before the scheduler reads the labels that give a Run its lane. */
    readonly beforeLabels?: Effect.Effect<void>;
    /** The loops that the instance keeps without running them, as when their plugin isn't loaded. */
    readonly unloaded?: ReadonlyArray<string>;
    /** Replaces operations of the fake executor, which runs no Attempt. */
    readonly executor?: Partial<Executor["Service"]>;
  },
  use: (fixture: {
    readonly root: InstanceDirectory;
    readonly steps: StepExecutor["Service"];
    readonly status: WorkerStatus["Service"];
    /** The credential holders of the declared workers, which key the engine's capacity groups. */
    readonly holders: (typeof CredentialHolders)["Service"];
    readonly instances: CurrentInstance["Service"];
    readonly checks: Array<string>;
    /** The decision models of each preflight that has any. */
    readonly decided: Array<string>;
    /** Returns the Agent `name` of the running instance. */
    readonly agentOf: (name: string) => Effect.Effect<Agent>;
    /** Returns a submission of the Loop `name` with the settings and the Agent that it has now. */
    readonly submissionFrom: (name: string, second: number) => Effect.Effect<Submission>;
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
      ...options.executor,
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
      const holders = Context.get(built, CredentialHolders);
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
        holders,
        instances,
        checks,
        decided,
        agentOf: (name) =>
          Effect.map(instances.get, ({ agents: loaded }) => {
            const found = loaded.find((entry) => entry.name === name);
            assert(found !== undefined, `the instance has the agent ${name}`);
            return found.agent;
          }),
        submissionFrom: (name, second) =>
          Effect.map(instances.get, (instance) => {
            const loop = instance.loops.find((entry) => entry.name === name);
            const found = instance.agents.find((entry) => entry.name === loop?.agent);
            assert(loop !== undefined && found !== undefined, `the instance has the loop ${name}`);
            return Submission.make({
              ...submissionOf(found.agent, second, name),
              ...runSettings(loop, { subject: "item" }),
            });
          }),
        readConfig: instances.get.pipe(
          Effect.flatMap(Context.get(operatorConfig, OperatorConfiguration).view),
          Effect.orDie,
        ),
      });
    }).pipe(Effect.provide(reloadableInstanceLayer(root, [], options.unloaded)));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
