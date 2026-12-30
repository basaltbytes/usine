import type { LoadedInstance } from "@usine/config/instance";
import type { Agent } from "@usine/core/agent";
import type { RunSnapshot } from "@usine/engine/run-reader";
import { Effect, Option } from "effect";
import { RetryAgentLimitedError } from "./errors.ts";

/**
 * Fails with `RetryAgentLimitedError` if an edited retry of `current` with `agent` could use Workers
 * that `agent` doesn't target, or lose those that the Run was limited to. The scheduler places every
 * Attempt by the targets of the Agent that the Run opened with, so the edit can name another Agent
 * only if neither targets Workers.
 */
export const checkRetryAgent = Effect.fn("Operator.checkRetryAgent")(function* (
  { agents }: Pick<LoadedInstance, "agents">,
  current: Pick<RunSnapshot, "run" | "agent" | "attempts">,
  agent: Agent,
) {
  const runId = current.run.id;
  const openedWith = current.attempts[0]?.agent ?? current.agent.name;
  yield* Effect.annotateCurrentSpan({ runId, openedWith, agent: agent.name });
  if (agent.name === openedWith) return;
  // A deleted Agent keeps the targets that the Run saved with it.
  const opened = [...agents, current.agent].find(({ name }) => name === openedWith);
  if (Option.isNone(agent.workers) && (opened === undefined || Option.isNone(opened.workers)))
    return;
  yield* Effect.logInfo(
    "Operator edit rejected; it changes the Run's Agent, and one of the two targets Workers",
    { runId, openedWith, agent: agent.name },
  );
  return yield* RetryAgentLimitedError.make({ runId, openedWith, agent: agent.name });
});
