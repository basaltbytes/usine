// @module-tag timing
import { assert, describe, it } from "@effect/vitest";
import { EditAndRetry } from "@usine/api/run";
import { AgentFile } from "@usine/config/agent";
import { LocalWorker, UsineConfig } from "@usine/config/factory";
import { LoadedInstance } from "@usine/config/instance";
import { AgentName } from "@usine/core/agent";
import { Attempt, AttemptId, AttemptNumber } from "@usine/core/attempt";
import { ProviderCapacityFailure } from "@usine/core/attempt/failure";
import type { RunId } from "@usine/core/run";
import { type TargetWorkers, WorkerName } from "@usine/core/worker";
import { LoopEffects } from "@usine/engine/effects";
import { RunEngine } from "@usine/engine/engine";
import { layer as engineLayer } from "@usine/engine/local-sqlite";
import { ProjectionRevision, RunSnapshot } from "@usine/engine/run-reader";
import { StepExecutor } from "@usine/engine/step-executor";
import type { ItemLabelMutation } from "@usine/github/item-writer";
import { Context, Effect, FileSystem, Layer, Option, type Path, Ref } from "effect";
import { Operator } from "../../src/operator/operator.ts";
import { fixedInstanceLayer } from "../support/current-instance.ts";
import { writeInstanceFiles } from "../support/instance-folder.ts";
import { eventually } from "../support/leases.ts";
import { alwaysHoldsLayer, noCycleBudgets } from "../support/polling.ts";
import { catalogPools } from "../support/pools.ts";
import {
  agentFile,
  attemptId,
  instance,
  type RecordedApproval,
  runId,
  snapshot,
  testLayer,
} from "../support/operator.ts";
import { agentMd, instanceYaml, loopMd, withFixture } from "../support/targeting.ts";

const a = [WorkerName.make("worker-a")];
const b = [WorkerName.make("worker-b")];

const agentWith = (name: string, workers?: TargetWorkers) =>
  AgentFile.make({
    ...agentFile,
    name: AgentName.make(name),
    workers: Option.fromUndefinedOr(workers),
  });

/**
 * Returns a Run that opened with the first of `agents`, whose Attempts ran `agents`, in order, and
 * whose next one runs the last of them.
 */
const runOf = (...agents: readonly [AgentFile, ...ReadonlyArray<AgentFile>]) => {
  const [first] = snapshot.attempts;
  assert(first !== undefined);
  return RunSnapshot.make({
    ...snapshot,
    agent: (agents.at(-1) ?? agents[0]).agent,
    openedWith: agents[0].agent,
    attempts: agents.map(({ name }, index) =>
      Attempt.make({
        ...first,
        id: AttemptId.make(`${attemptId}-${index}`),
        number: AttemptNumber.make(index + 1),
        agent: name,
      }),
    ),
  });
};

/** Returns the fixture instance with `roster` and two workers. */
const instanceWith = (roster: ReadonlyArray<AgentFile>) =>
  Effect.map(instance, ({ config, ...rest }) =>
    LoadedInstance.make({
      ...rest,
      config: UsineConfig.make({
        ...config,
        workers: [...a, ...b].map((name) =>
          LocalWorker.make({ name, kind: "local", maxConcurrentAttempts: 1 }),
        ),
      }),
      agents: roster,
      loops: [],
    }),
  );

type RetryAction = (
  operator: Operator["Service"],
  run: RunSnapshot,
) => ReturnType<Operator["Service"]["editAndRetry"]>;

/** Edits and retries the Run with the Agent `name`, and keeps its task. */
const editTo =
  (name: string): RetryAction =>
  (operator, { run, task }) =>
    operator.editAndRetry(run.id, EditAndRetry.make({ task, agent: AgentName.make(name) }));

const withCurrentAgent: RetryAction = (operator, { run }) => operator.retryWithCurrentAgent(run.id);

/**
 * Retries `run` with `action` through the operator of the instance `loaded`, which passes an
 * accepted retry to `retry`. Returns the refusal, if any.
 */
const retryThrough = Effect.fn(function* (
  run: RunSnapshot,
  loaded: LoadedInstance,
  action: RetryAction,
  retry: RunEngine["Service"]["retry"],
) {
  const approved = yield* Ref.make<ReadonlyArray<RecordedApproval>>([]);
  const moved = yield* Ref.make<ItemLabelMutation | null>(null);
  const reads = yield* Ref.make(0);
  const revision = yield* Ref.make(Option.some(ProjectionRevision.make(1)));
  return yield* Effect.gen(function* () {
    const operator = yield* Operator;
    return yield* action(operator, run).pipe(Effect.flip, Effect.option);
  }).pipe(
    Effect.provide(
      testLayer(approved, moved, reads, revision, run, noCycleBudgets, {
        retry,
        intervene: () => Effect.die("unused"),
        runAgain: () => Effect.die("unused"),
      }).pipe(Layer.provide(fixedInstanceLayer(loaded))),
    ),
  );
});

/** Retries `run` with `action`, and returns the refusal and the Agents that the engine got. */
const retryWith = Effect.fn(function* (
  run: RunSnapshot,
  roster: ReadonlyArray<AgentFile>,
  action: RetryAction,
) {
  const retried: Array<string> = [];
  const loaded = yield* instanceWith(roster);
  const refusal = yield* retryThrough(run, loaded, action, (_runId, request) =>
    Effect.sync(() => {
      const amendment = request?.amendment ?? Option.none();
      if (Option.isSome(amendment)) retried.push(amendment.value.agent.name);
    }),
  );
  return { refusal, retried };
});

/**
 * Runs `use` with the operator, the SQLite engine and the scheduler of an instance that has two
 * workers and `files`. The provider refuses every Attempt for lack of capacity, so a Run waits after
 * each Attempt, and a Run submitted after a refusal waits without any.
 */
const withRefusingProvider = <A, E, R>(
  files: ReadonlyArray<readonly [string, string]>,
  use: (fixture: {
    /** Submits an Event of the Loop `app/work` and returns the Run that it opens. */
    readonly submit: (second: number) => Effect.Effect<RunId>;
    /** Edits and retries the Run with the Agent `name`, and asserts that the operator accepts it. */
    readonly accepts: (runId: RunId, name: string) => Effect.Effect<void>;
    /** Asserts that the operator refuses the Agent `name` for the Run, which opened with `dev`. */
    readonly refuses: (runId: RunId, name: string) => Effect.Effect<void>;
    /** Asserts that the Run waits for the provider after `attempts`, each "agent on worker". */
    readonly waitsAfter: (runId: RunId, attempts: ReadonlyArray<string>) => Effect.Effect<void>;
    /** Writes `changed`, removes `removed`, and reloads the instance. */
    readonly reload: (
      changed: ReadonlyArray<readonly [string, string]>,
      removed?: ReadonlyArray<string>,
    ) => Effect.Effect<void, never, FileSystem.FileSystem | Path.Path>;
  }) => Effect.Effect<A, E, R>,
) =>
  withFixture(
    [["usine.yaml", instanceYaml([{ name: "worker-a" }, { name: "worker-b" }])], ...files],
    {
      executor: {
        isLive: () => Effect.succeed(false),
        outcome: () => Effect.succeedNone,
        cancel: () => Effect.void,
      },
    },
    ({ steps, instances, root, submissionFrom }) =>
      Effect.gen(function* () {
        const context = yield* Layer.build(
          engineLayer(root).pipe(
            Layer.provide([
              Layer.succeed(StepExecutor)({
                ...steps,
                execute: () =>
                  ProviderCapacityFailure.make({ message: "The provider is at capacity" }),
              }),
              catalogPools,
              alwaysHoldsLayer,
              LoopEffects.none,
            ]),
          ),
        );
        const engine = Context.get(context, RunEngine);
        const edit = Effect.fn(function* (runId: RunId, name: string) {
          const run = yield* Effect.orDie(engine.inspect(runId));
          const loaded = yield* instances.get;
          return yield* retryThrough(run, loaded, editTo(name), engine.retry);
        });
        return yield* use({
          submit: (second) =>
            Effect.gen(function* () {
              const submission = yield* submissionFrom("app/work", second);
              const submitted = yield* engine.submit(submission);
              assert(submitted._tag === "Claimed");
              return submitted.runId;
            }).pipe(Effect.orDie),
          accepts: (runId, name) =>
            Effect.map(edit(runId, name), (refusal) => {
              assert.deepStrictEqual(refusal, Option.none());
            }),
          refuses: (runId, name) =>
            Effect.map(edit(runId, name), (refusal) => {
              assert(Option.isSome(refusal) && refusal.value._tag === "RetryAgentLimitedError");
              assert.deepStrictEqual(refusal.value.data, {
                runId,
                openedWith: AgentName.make("dev"),
                agent: AgentName.make(name),
              });
            }),
          waitsAfter: (runId, attempts) =>
            Effect.gen(function* () {
              const [run] = yield* eventually(
                Effect.all([engine.inspect(runId), engine.capacityWaits]),
                ([current, waits]) =>
                  current.attempts.length >= attempts.length &&
                  current.attempts.every(({ endedAt }) => Option.isSome(endedAt)) &&
                  waits.some(({ runIds }) => runIds.includes(runId)),
              );
              assert.deepStrictEqual(
                run.attempts.map(({ agent, worker }) => `${agent} on ${worker}`),
                attempts,
              );
            }).pipe(Effect.orDie),
          reload: (changed, removed = []) =>
            Effect.gen(function* () {
              const fs = yield* FileSystem.FileSystem;
              yield* writeInstanceFiles(root, changed);
              yield* Effect.forEach(removed, (path) => fs.remove(`${root}/${path}`));
              yield* instances.reload;
            }).pipe(Effect.orDie),
        });
      }),
  );

const model = ["claude", "claude-sonnet-4-6"] as const;

describe("Edit and retry with target workers", () => {
  // Catches an edited retry that runs an agent on a worker that the agent doesn't target.
  it.effect.each([
    {
      edit: "from an agent of worker-a to one of worker-b",
      run: runOf(agentWith("dev", a)),
      roster: [agentWith("dev", a), agentWith("second", b)],
    },
    {
      edit: "from an agent without workers to one with workers",
      run: runOf(agentWith("dev")),
      roster: [agentWith("dev"), agentWith("second", b)],
    },
    {
      edit: "from an agent with workers to one without workers",
      run: runOf(agentWith("dev", a)),
      roster: [agentWith("dev", a), agentWith("second")],
    },
    {
      edit: "from a deleted agent that had workers when the run opened",
      run: runOf(agentWith("dev", a)),
      roster: [agentWith("second")],
    },
    {
      edit: "that keeps the agent of an earlier edit, which has workers now",
      run: runOf(agentWith("dev"), agentWith("second")),
      roster: [agentWith("dev"), agentWith("second", b)],
    },
  ])("refuses an edit $edit, and leaves the run unchanged", ({ run, roster }) =>
    Effect.gen(function* () {
      const { refusal, retried } = yield* retryWith(run, roster, editTo("second"));
      assert(Option.isSome(refusal) && refusal.value._tag === "RetryAgentLimitedError");
      assert.deepStrictEqual(refusal.value.data, {
        runId,
        openedWith: AgentName.make("dev"),
        agent: AgentName.make("second"),
      });
      assert.deepStrictEqual(retried, []);
    }),
  );

  // Catches a refusal of an edit that can't change the workers that the run may use.
  it.effect.each([
    {
      edit: "that keeps the agent",
      run: runOf(agentWith("dev", a)),
      roster: [agentWith("dev", a)],
      agent: "dev",
    },
    {
      edit: "between two agents without workers",
      run: runOf(agentWith("dev")),
      roster: [agentWith("dev"), agentWith("second"), agentWith("other", b)],
      agent: "second",
    },
    {
      edit: "back to the agent that the run opened with",
      run: runOf(agentWith("dev"), agentWith("second")),
      roster: [agentWith("dev", a), agentWith("second")],
      agent: "dev",
    },
  ])("accepts an edit $edit", ({ run, roster, agent }) =>
    Effect.gen(function* () {
      const { refusal, retried } = yield* retryWith(run, roster, editTo(agent));
      assert.deepStrictEqual(refusal, Option.none());
      assert.deepStrictEqual(retried, [agent]);
    }),
  );

  // Catches a guard that takes the agent of the first attempt for the one that the run opened with.
  it.live("limits a run by the agent that it opened with, which never had an attempt", () =>
    withRefusingProvider(
      [
        ["agents/dev.md", agentMd(...model)],
        ["agents/second.md", agentMd(...model)],
        ["agents/third.md", agentMd(...model)],
        ["projects/app/loops/work.md", loopMd("dev")],
      ],
      ({ submit, accepts, refuses, waitsAfter, reload }) =>
        Effect.gen(function* () {
          const refusedFirst = yield* submit(1);
          yield* waitsAfter(refusedFirst, ["dev on worker-a"]);
          const runId = yield* submit(2);
          yield* waitsAfter(runId, []);
          yield* accepts(runId, "second");
          yield* waitsAfter(runId, ["second on worker-a"]);

          yield* reload([["agents/dev.md", agentMd(...model, b)]]);
          yield* refuses(runId, "third");
          yield* accepts(runId, "dev");
          yield* waitsAfter(runId, ["second on worker-a", "dev on worker-b"]);
        }),
    ),
  );

  // Catches a guard that reads a deleted agent's workers from the definition of an earlier edit.
  it.live("limits a run by the workers that its deleted agent had when the run opened", () =>
    withRefusingProvider(
      [
        ["agents/dev.md", agentMd(...model, b)],
        ["agents/third.md", agentMd(...model)],
        ["projects/app/loops/work.md", loopMd("dev")],
      ],
      ({ submit, accepts, refuses, waitsAfter, reload }) =>
        Effect.gen(function* () {
          const runId = yield* submit(1);
          yield* waitsAfter(runId, ["dev on worker-b"]);

          yield* reload([["agents/dev.md", agentMd(...model)]]);
          yield* accepts(runId, "dev");
          yield* waitsAfter(runId, ["dev on worker-b", "dev on worker-a"]);

          yield* reload([["projects/app/loops/work.md", loopMd("third")]], ["agents/dev.md"]);
          yield* refuses(runId, "third");
          yield* waitsAfter(runId, ["dev on worker-b", "dev on worker-a"]);
        }),
    ),
  );
});

describe("Retry with current agent with target workers", () => {
  // Catches a retry that runs the agent of an earlier edit on a worker that the agent doesn't target.
  it.effect("refuses the agent of an earlier edit, which has workers now", () =>
    Effect.gen(function* () {
      const { refusal, retried } = yield* retryWith(
        runOf(agentWith("dev"), agentWith("second")),
        [agentWith("dev"), agentWith("second", b)],
        withCurrentAgent,
      );
      assert(Option.isSome(refusal) && refusal.value._tag === "RetryAgentLimitedError");
      assert.deepStrictEqual(refusal.value.data, {
        runId,
        openedWith: AgentName.make("dev"),
        agent: AgentName.make("second"),
      });
      assert.deepStrictEqual(retried, []);
    }),
  );

  // Catches a refusal of a retry that can't change the workers that the run may use.
  it.effect.each([
    {
      agent: "the agent that the run opened with, which has workers now",
      run: runOf(agentWith("dev")),
      roster: [agentWith("dev", a)],
      retries: "dev",
    },
    {
      agent: "the agent of an earlier edit between two agents without workers",
      run: runOf(agentWith("dev"), agentWith("second")),
      roster: [agentWith("dev"), agentWith("second")],
      retries: "second",
    },
  ])("accepts $agent", ({ run, roster, retries }) =>
    Effect.gen(function* () {
      const { refusal, retried } = yield* retryWith(run, roster, withCurrentAgent);
      assert.deepStrictEqual(refusal, Option.none());
      assert.deepStrictEqual(retried, [retries]);
    }),
  );
});
