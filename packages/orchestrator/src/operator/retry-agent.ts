import type { LoadedInstance } from "@usine/config/instance";
import type { Agent } from "@usine/core/agent";
import type { RunSnapshot } from "@usine/engine/run-reader";
import { Effect, Option } from "effect";
import { RetryAgentLimitedError } from "./errors.ts";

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
