import type { BoardMoveProgress } from "~/hooks/projects/moves";

export const moveProgressMessage = (phase: BoardMoveProgress["phase"]): string =>
  phase === "saving" ? "Moving…" : "Saved on GitHub · syncing…";

export const moveToLaneLabel = (lane: string) => `Move to ${lane}`;

export const laneFoldCommand = (lane: string, folded: boolean) =>
  `${folded ? "Open" : "Fold"} ${lane} lane`;

export const loadingTasks = "Loading tasks…";
export const retryTasks = "Could not load tasks. Retry";

/** Returns text such as `3 need attention, 1 running`, without a part whose count is 0. */
export const projectWorkLabel = (attention: number, running: number): string =>
  [
    attention > 0 ? `${attention} ${attention === 1 ? "needs" : "need"} attention` : "",
    running > 0 ? `${running} running` : "",
  ]
    .filter((part) => part !== "")
    .join(", ");
