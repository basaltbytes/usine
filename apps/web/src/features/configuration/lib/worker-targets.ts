import type { AgentFileView, ConfigurationView, LoopFileView } from "@usine/api/configuration";

/**
 * Returns whether the reader sees worker targets. The server sends the workers, and the lists that
 * name them, only to an instance admin.
 */
export const showsWorkerTargets = ({ workers }: ConfigurationView): boolean => workers.length > 0;

/** Returns the workers that both `loop` and its `agent` allow, or null when neither restricts them. */
export const eligibleWorkers = (
  loop: Pick<LoopFileView, "workers">,
  agent: Pick<AgentFileView, "workers"> | undefined,
): readonly string[] | null => {
  const allowed = agent?.workers ?? null;
  if (loop.workers === null || allowed === null) return loop.workers ?? allowed;
  return loop.workers.filter((worker) => allowed.includes(worker));
};
