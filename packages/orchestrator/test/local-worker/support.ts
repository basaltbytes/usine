import { fileURLToPath } from "node:url";
import { PluginName } from "@usine/core/plugin";
import { LoopEffects } from "@usine/engine/effects";
import { harnessesLive } from "@usine/agents/harness/node";
import { jsonKey } from "@usine/core/json-key";
import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { UsineConfig } from "@usine/config/factory";
import { Agent, AgentPersona, AgentName } from "@usine/core/agent";
import { Effort, Harness, BrainSpec, ModelId } from "@usine/core/agent/brain";
import { type AttemptId, AttemptTask, AttemptWindow, AttemptWindows } from "@usine/core/attempt";
import { Event, DedupKey, EventId } from "@usine/core/event";
import { InstanceDirectory } from "@usine/core/instance";
import { ItemKey } from "@usine/core/item";
import { LoopName } from "@usine/core/loop";
import { RepositoryName, RepositoryRevision } from "@usine/core/repository";
import type { RunId } from "@usine/core/run";
import { StepName } from "@usine/core/step";
import { RunEngine, Submission } from "@usine/engine/engine";
import { TranscriptAllQuery } from "@usine/engine/transcript";
import { HarnessModels, HarnessReady } from "@usine/core/agent/capability";
import { anthropic } from "@usine/core/agent/provider";
import {
  ContainerCpus,
  ContainerLimits,
  ContainerMemoryMib,
  ContainerPids,
} from "@usine/core/worker";
import type { AttemptRuntime } from "@usine/durable/attempt-runtime";
import { hostLoginLockLayer, CodeHost, MachineCheck, WorkerCredential } from "@usine/executor";
import type { HarnessProbe, LocalExecutorOptions } from "@usine/executor/local";
import { DateTime, Effect, FileSystem, Layer, Option, Path, Redacted, Schema } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { layer as localExecutorLayer } from "@usine/executor/local";
import { layer as localEngineLayer } from "@usine/engine/local-sqlite";
import { stepExecutorLayer } from "../../src/scheduler/scheduler.ts";
import { stubAttemptRuntime, StubStorage } from "@usine/durable/testing";
import { fixedConfigLayer } from "../support/current-instance.ts";
import { testAppLayer } from "../support/github-app.ts";
import { alwaysHoldsLayer } from "../support/polling.ts";
import { catalogPools } from "../support/pools.ts";
import { schedulerTestLayer } from "../support/sources.ts";

/**
 * Returns windows where `attemptId` is the only Attempt of its Agent on the Item, open since before
 * any test time, so the harvest keeps every signed comment.
 */
export const aloneOnItem = (attemptId: AttemptId) => {
  const own = AttemptWindow.make({
    attemptId,
    startedAt: DateTime.makeUnsafe(0),
    endedAt: Option.none(),
  });
  return Effect.succeed(
    AttemptWindows.make({
      own: Option.some(own),
      overlapping: [],
      run: { attempts: [own], overlapping: [] },
    }),
  );
};

export const TOKEN = "one-attempt-test-token";
// Each live transition crosses real git worktree and child-process boundaries. The 10-second poll
// horizon allows for slow CI hosts, and the 10 ms interval still reports the last durable state
// when a transition stalls.
export const STATE_POLL_ATTEMPTS = 1_000;
// The capacity test completes three sequential Attempt lifecycles, so its
// per-test ceiling must cover more than one state-poll horizon plus cleanup.
export const LIVE_TEST_TIMEOUT = 30_000;

/** Reports every brain ready without probing the machine's harness CLIs. */
export const harnessReady: HarnessProbe = (brain) =>
  Effect.succeed(HarnessReady.make({ harness: brain.harness }));

export const testAgent = Agent.make({
  name: AgentName.make("developer"),
  brain: BrainSpec.make({
    harness: Harness.make("claude"),
    model: ModelId.make("claude-sonnet-4-6"),
    options: { effort: Effort.make("high") },
  }),
  persona: AgentPersona.make("Implement the task."),
});

/** The check of a machine that lists the models of `testAgent`'s harness and has a finding. */
export const testMachineCheck = MachineCheck.make({
  brains: [testAgent.brain],
  containerLimits: Option.some(
    ContainerLimits.make({
      cpus: ContainerCpus.make(3.5),
      memoryMib: ContainerMemoryMib.make(7168),
      pids: ContainerPids.make(60976),
    }),
  ),
  findings: ["The SSH user can't read the kernel journal"],
  gatewayUpgrade: Option.some(
    "Gateway usine-gateway is older than this orchestrator: it has no provider-credentials admin API, so Settings can't manage its provider logins. Upgrade @usine/gateway on it to the release that matches the orchestrator.",
  ),
  models: [
    HarnessModels.make({
      harness: testAgent.brain.harness,
      provider: anthropic.id,
      models: [testAgent.brain.model],
    }),
  ],
});

/** The `settings` block of a `usine.yaml`, with snake_case keys. */
export type SettingsInput = (typeof UsineConfig.Encoded)["settings"];

/** Decodes the test instance's configuration with `settings` as its `settings` block. */
export const configWith = (settings?: SettingsInput) => {
  const input = {
    version: 1,
    repos: [{ name: "acme/demo" }],
    workers: [{ name: "local", kind: "local", max_concurrent_attempts: 1 }],
  } as const;
  return Schema.decodeEffect(UsineConfig)(settings === undefined ? input : { ...input, settings });
};

export const config = configWith();

export const workerCredential = (value: Redacted.Redacted<string>) =>
  WorkerCredential.make({
    value,
    expiresAt: DateTime.makeUnsafe(DateTime.toEpochMillis(DateTime.nowUnsafe()) + 3600000),
  });

export const credentialLayer = Layer.succeed(CodeHost)({
  cloneUrl: (name) => `https://github.com/${name}.git`,
  webUrl: (name) => `https://github.com/${name}`,
  credential: () => Redacted.make(TOKEN).pipe(workerCredential, Effect.succeed),
});

export const run = Effect.fn("test.git")(function* (
  command: string,
  args: ReadonlyArray<string>,
  cwd?: string,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const exitCode = yield* spawner.exitCode(ChildProcess.make(command, args, { cwd }));
  if (Number(exitCode) !== 0) {
    return yield* Effect.die(`${command} ${args.join(" ")} exited with ${String(exitCode)}`);
  }
});

export const output = Effect.fn("test.gitOutput")(function* (
  command: string,
  args: ReadonlyArray<string>,
  cwd?: string,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* spawner.string(ChildProcess.make(command, args, { cwd }), {
    includeStderr: true,
  });
});

const GITHUB_GH = fileURLToPath(new URL("../fixtures/github.mjs", import.meta.url));

/** Replaces the machine's `gh` with the GitHub fixture, started with `flags` after its arguments. */
export const gitHubFixture = (flags: ReadonlyArray<string> = []) =>
  Layer.effect(
    ChildProcessSpawner.ChildProcessSpawner,
    Effect.map(ChildProcessSpawner.ChildProcessSpawner, (spawner) =>
      ChildProcessSpawner.make((command) =>
        command._tag === "StandardCommand" && command.command === "gh"
          ? spawner.spawn(
              ChildProcess.make(
                process.execPath,
                [GITHUB_GH, ...command.args, ...flags],
                command.options,
              ),
            )
          : spawner.spawn(command),
      ),
    ),
  );

/** Seeds `<root>/seed` with one commit on `main` pushed to the bare `<root>/origin.git`, and returns the remote path. */
export const makeRemote = Effect.fn("test.makeRemote")(function* (root: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const remote = path.join(root, "origin.git");
  const seed = path.join(root, "seed");
  yield* fileSystem.makeDirectory(seed, { recursive: true });
  yield* run("git", ["init", "--bare", "--initial-branch=main", remote]);
  yield* run("git", ["init"], seed);
  yield* run("git", ["config", "user.name", "Usine Test"], seed);
  yield* run("git", ["config", "user.email", "usine@example.invalid"], seed);
  yield* fileSystem.writeFileString(path.join(seed, "README.md"), "# fixture\n");
  yield* run("git", ["add", "README.md"], seed);
  yield* run("git", ["commit", "-m", "fixture"], seed);
  yield* run("git", ["branch", "-M", "main"], seed);
  yield* run("git", ["remote", "add", "origin", remote], seed);
  yield* run("git", ["push", "origin", "main"], seed);
  return remote;
});

export const submission = (number: number, receivedAt = `2026-08-30T12:00:0${number}Z`) =>
  Submission.make({
    source: Option.some(PluginName.make("github")),
    event: Event.make({
      id: EventId.make(`local-event-${number}`),
      dedupKey: DedupKey.make(`local/item-${number}/main`),
      payload: { number },
      receivedAt: DateTime.makeUnsafe(receivedAt),
    }),
    itemKey: ItemKey.make(`item-${number}`),
    loop: LoopName.make("local-worker"),
    step: StepName.make("execute"),
    approval: "none",
    repository: RepositoryName.make("acme/demo"),
    revision: RepositoryRevision.make("main"),
    task: AttemptTask.make(`Complete local task ${number}`),
    agent: testAgent,
  });

export const waitFor = Effect.fn("test.waitFor")(function* (
  engine: RunEngine["Service"],
  runId: RunId,
  state: "Running" | "Succeeded" | "Failed" | "Canceled",
) {
  let snapshot = yield* engine.inspect(runId);
  for (let poll = 0; poll < STATE_POLL_ATTEMPTS; poll += 1) {
    if (snapshot.run.state._tag === state) return snapshot;
    if (state === "Succeeded" && snapshot.run.state._tag === "Failed") {
      const json1 = jsonKey(snapshot.attempts.map((attempt) => attempt.outcome));
      return yield* Effect.die(json1);
    }
    yield* Effect.sleep("10 millis");
    snapshot = yield* engine.inspect(runId);
  }
  return yield* Effect.die(
    `Run ${runId} did not become ${state}; state=${snapshot.run.state._tag}; attempts=${snapshot.attempts.map((attempt) => Option.match(attempt.outcome, { onNone: () => "open", onSome: (outcome) => outcome._tag })).join(",")}`,
  );
});

/** Waits until the parent task has reported Started, so the Attempt's worktree is checked out and in use. */
export const waitForStarted = Effect.fn("test.waitForStarted")(function* (
  engine: RunEngine["Service"],
  attemptId: AttemptId,
) {
  for (let poll = 0; poll < STATE_POLL_ATTEMPTS; poll += 1) {
    const transcript = yield* engine.transcript(TranscriptAllQuery.make({ attemptId }));
    if (transcript.some(({ envelope }) => envelope.payload._tag === "Started")) return;
    yield* Effect.sleep("10 millis");
  }
  return yield* Effect.die(`Attempt ${attemptId} never reported Started`);
});

/**
 * Waits for the first Attempt's salvage record, which the executor writes after the Run's state is
 * final.
 */
export const waitForSalvage = Effect.fn("test.waitForSalvage")(function* (
  engine: RunEngine["Service"],
  runId: RunId,
) {
  for (let poll = 0; poll < STATE_POLL_ATTEMPTS; poll += 1) {
    const salvage = (yield* engine.inspect(runId)).attempts[0]?.salvage;
    if (salvage !== undefined && Option.isSome(salvage)) return salvage.value;
    yield* Effect.sleep("10 millis");
  }
  return yield* Effect.die(`Run ${runId} recorded no salvage`);
});

/** Overrides for a test runtime: parent tasks, credentials, or executor settings. */
export interface LocalRuntimeOptions {
  readonly attemptRuntime?: Layer.Layer<AttemptRuntime>;
  readonly platform?: Layer.Layer<NodeServices.NodeServices>;
  readonly credentials?: Layer.Layer<CodeHost>;
  readonly labels?: Layer.Layer<LoopEffects>;
  readonly executor?: Omit<LocalExecutorOptions, "instanceDirectory">;
  /** The instance's `settings` block. */
  readonly settings?: SettingsInput;
}

/**
 * Returns the orchestrator layer for one local Worker over `remote`, building a new runtime on each
 * call.
 */
export const localRuntime = (
  instance: InstanceDirectory,
  remote: string,
  options: LocalRuntimeOptions = {},
) =>
  Layer.unwrap(
    Effect.map(configWith(options.settings), (configuration) =>
      localEngineLayer(instance).pipe(
        Layer.provide(catalogPools),
        Layer.provide(
          stepExecutorLayer(configuration, []).pipe(
            Layer.provide(schedulerTestLayer),
            Layer.provide(
              localExecutorLayer({
                instanceDirectory: instance,
                repositoryUrl: () => remote,
                interruptGrace: "100 millis",
                harnessReadiness: harnessReady,
                ...options.executor,
              }).pipe(Layer.provide(options.platform ?? NodeServices.layer)),
            ),
            Layer.provide(fixedConfigLayer(configuration)),
            Layer.provide(testAppLayer),
          ),
        ),
        Layer.provide(options.credentials ?? credentialLayer),
        Layer.provide(options.attemptRuntime ?? stubAttemptRuntime(new StubStorage())),
        Layer.provide(harnessesLive.pipe(Layer.provide(options.platform ?? NodeServices.layer))),
        Layer.provide(hostLoginLockLayer),
        Layer.provide(alwaysHoldsLayer),
        Layer.provide(options.labels ?? LoopEffects.none),
      ),
    ),
  );

/**
 * Waits until startup has reconciled the Attempts of the closed Run `runId`. A cancel waits for that
 * and then changes nothing on a closed Run.
 */
export const startupReconciled = (engine: RunEngine["Service"], runId: RunId) =>
  engine.cancel(runId).pipe(Effect.timeout("10 seconds"));

export const withLocalEngine = <A, E, R>(
  options: LocalRuntimeOptions,
  use: (options: {
    readonly engine: RunEngine["Service"];
    readonly instance: InstanceDirectory;
    readonly remote: string;
  }) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "usine-local-worker-" });
    const instance = InstanceDirectory.make(root);
    const remote = yield* makeRemote(root);
    return yield* Effect.gen(function* () {
      const engine = yield* RunEngine;
      return yield* use({ engine, instance, remote });
    }).pipe(Effect.provide(localRuntime(instance, remote, options)));
  }).pipe(Effect.provide([NodeServices.layer, NodeCrypto.layer]));
