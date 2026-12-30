import { assert, describe, it } from "@effect/vitest";
import { EditAndRetry } from "@usine/api/run";
import { AgentFile } from "@usine/config/agent";
import { LocalWorker, UsineConfig } from "@usine/config/factory";
import { LoadedInstance } from "@usine/config/instance";
import { AgentName } from "@usine/core/agent";
import { Attempt, AttemptId, AttemptNumber } from "@usine/core/attempt";
import { type TargetWorkers, WorkerName } from "@usine/core/worker";
import { ProjectionRevision, RunSnapshot } from "@usine/engine/run-reader";
import type { ItemLabelMutation } from "@usine/github/item-writer";
import { Effect, Layer, Option, Ref } from "effect";
import { Operator } from "../../src/operator/operator.ts";
import { fixedInstanceLayer } from "../support/current-instance.ts";
import { noCycleBudgets } from "../support/polling.ts";
import {
  agentFile,
  attemptId,
  instance,
  type RecordedApproval,
  runId,
  snapshot,
  testLayer,
} from "../support/operator.ts";

const a = [WorkerName.make("worker-a")];
const b = [WorkerName.make("worker-b")];

const agentWith = (name: string, workers?: TargetWorkers) =>
  AgentFile.make({
    ...agentFile,
    name: AgentName.make(name),
    workers: Option.fromUndefinedOr(workers),
  });

/** Returns a Run whose Attempts ran `agents`, in order, and whose next one runs the last of them. */
const runOf = (...agents: readonly [AgentFile, ...ReadonlyArray<AgentFile>]) => {
  const [first] = snapshot.attempts;
  assert(first !== undefined);
  return RunSnapshot.make({
    ...snapshot,
    agent: (agents.at(-1) ?? agents[0]).agent,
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

/** Edits and retries `run` with `agent`, and returns the refusal and the Agents that the engine got. */
const editRetry = Effect.fn(function* (
  run: RunSnapshot,
  roster: ReadonlyArray<AgentFile>,
  agent: string,
) {
  const retried: Array<string> = [];
  const approved = yield* Ref.make<ReadonlyArray<RecordedApproval>>([]);
  const moved = yield* Ref.make<ItemLabelMutation | null>(null);
  const reads = yield* Ref.make(0);
  const revision = yield* Ref.make(Option.some(ProjectionRevision.make(1)));
  const loaded = yield* instanceWith(roster);
  const refusal = yield* Effect.gen(function* () {
    const operator = yield* Operator;
    return yield* operator
      .editAndRetry(runId, EditAndRetry.make({ task: run.task, agent: AgentName.make(agent) }))
      .pipe(Effect.flip, Effect.option);
  }).pipe(
    Effect.provide(
      testLayer(approved, moved, reads, revision, run, noCycleBudgets, {
        retry: (_runId, request) =>
          Effect.sync(() => {
            const amendment = request?.amendment ?? Option.none();
            if (Option.isSome(amendment)) retried.push(amendment.value.agent.name);
          }),
        intervene: () => Effect.die("unused"),
        runAgain: () => Effect.die("unused"),
      }).pipe(Layer.provide(fixedInstanceLayer(loaded))),
    ),
  );
  return { refusal, retried };
});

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
      const { refusal, retried } = yield* editRetry(run, roster, "second");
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
      const { refusal, retried } = yield* editRetry(run, roster, agent);
      assert.deepStrictEqual(refusal, Option.none());
      assert.deepStrictEqual(retried, [agent]);
    }),
  );
});
