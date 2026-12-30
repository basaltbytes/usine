import { disjointWorkers, type LoadedInstance, type LoopTargets } from "@usine/config/instance";
import type { Agent } from "@usine/core/agent";
import type { RunId } from "@usine/core/run";
import type { RunSnapshot } from "@usine/engine/run-reader";
import { Effect, Option } from "effect";
import { AgentWorkersDisjointError, RetryAgentLimitedError } from "./errors.ts";

/**
 * Fails with `RetryAgentLimitedError` if a retry of `current` with `agent` could use Workers that
 * `agent` doesn't target, or lose those that the Run was limited to. The scheduler places every
 * Attempt by the targets of the Agent that the Run opened with, so the retry can use another Agent
 * only if neither targets Workers.
 */
export const checkRetryAgent = Effect.fn("Operator.checkRetryAgent")(function* (
  { agents }: Pick<LoadedInstance, "agents">,
  current: Pick<RunSnapshot, "run" | "openedWith">,
  agent: Agent,
) {
  const runId = current.run.id;
  const openedWith = current.openedWith.name;
  yield* Effect.annotateCurrentSpan({ runId, openedWith, agent: agent.name });
  if (agent.name === openedWith) return;
  // A deleted Agent keeps the targets that it had when the Run opened.
  const opened = agents.find(({ name }) => name === openedWith) ?? current.openedWith;
  if (Option.isNone(agent.workers) && Option.isNone(opened.workers)) return;
  yield* Effect.logInfo(
    "Operator retry rejected; its Agent isn't the one that the Run opened with, and one of the two targets Workers",
    { runId, openedWith, agent: agent.name },
  );
  return yield* RetryAgentLimitedError.make({ runId, openedWith, agent: agent.name });
});

/**
 * Fails with `AgentWorkersDisjointError` if a new Run of `loop` with `agent` could use no Worker,
 * because both target Workers and have none in common. Configuration validation refuses the same
 * pair in a loop file.
 */
export const checkRunAgainAgent = Effect.fn("Operator.checkRunAgainAgent")(function* (
  runId: RunId,
  loop: Pick<LoopTargets, "name" | "workers">,
  agent: Agent,
) {
  yield* Effect.annotateCurrentSpan({ runId, loop: loop.name, agent: agent.name });
  const disjoint = disjointWorkers(loop.workers, agent.workers);
  if (Option.isNone(disjoint)) return;
  const targets = { loopWorkers: disjoint.value.loop, agentWorkers: disjoint.value.agent };
  yield* Effect.logInfo("Run again rejected; the Loop and the Agent have no Worker in common", {
    runId,
    loop: loop.name,
    agent: agent.name,
    ...targets,
  });
  return yield* AgentWorkersDisjointError.make({
    runId,
    loop: loop.name,
    agent: agent.name,
    ...targets,
  });
});
