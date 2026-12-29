import { catalog } from "@usine/agents/harness";
import { coreMessage } from "@usine/api/messages";
import type { AgentFile } from "@usine/config/agent";
import type { Worker } from "@usine/config/factory";
import { eligibleWorkersForAgent } from "@usine/config/instance";
import type { LoopFile } from "@usine/config/loop";
import type { Message } from "@usine/core/message";
import { Array as Arr, Option } from "effect";
import type { WorkerPreflight } from "../../worker-status.ts";

/**
 * Returns a warning for the model of `agent`, and one for its decision model, when no eligible
 * Worker that listed the models of the agent's harness offers it. The last preflight of each Worker
 * has its lists. Ignores a paused Worker, any Worker `agent` cannot run on, and a list of another
 * provider than the model's. A model that no eligible Worker checked gets no warning.
 */
export const agentModelWarnings = (
  agent: Pick<AgentFile, "name" | "harness" | "model" | "decision" | "workers">,
  workers: ReadonlyArray<Pick<Worker, "name" | "paused">>,
  preflights: ReadonlyArray<WorkerPreflight>,
  loops: ReadonlyArray<Pick<LoopFile, "agent" | "workers">> = [],
): ReadonlyArray<Message> => {
  const lists = eligibleWorkersForAgent(workers, agent, loops)
    .filter(({ paused }) => !paused)
    .flatMap(({ name }) =>
      preflights
        .filter(({ worker }) => worker === name)
        .flatMap(({ harnesses }) => harnesses.flatMap(({ models }) => models))
        .filter(({ harness }) => harness === agent.harness)
        .map(({ provider, models }) => ({ worker: name, provider, models })),
    );
  const models = Arr.dedupe([
    agent.model,
    ...Option.toArray(Option.map(agent.decision, ({ model }) => model)),
  ]);
  return models.flatMap((model) => {
    const provider = catalog.modelProvider({ harness: agent.harness, model });
    const checked = lists.filter((list) =>
      Option.exists(provider, ({ id }) => id === list.provider),
    );
    if (checked.length === 0 || checked.some((list) => list.models.includes(model))) return [];
    return [
      coreMessage("usine.agent_model_not_offered", {
        model,
        harness: agent.harness,
        workers: checked.map(({ worker }) => worker).join(", "),
      }),
    ];
  });
};
