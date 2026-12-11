import type { BoardTaskView } from "@usine/api/board";
import type { RunSummaryView } from "@usine/api/run";

/**
 * Returns the run fields of a board card that shows `preferred`, as `runs` holds it, and keeps
 * every other run of `runs` (in run-opening order) as context.
 */
export const cardRuns = (
  runs: ReadonlyArray<RunSummaryView>,
  preferred: RunSummaryView | null,
): Pick<BoardTaskView, "run" | "runCount" | "attemptCount" | "runContext" | "loopStates"> => ({
  run: runs.find(({ id }) => id === preferred?.id) ?? preferred,
  runCount: runs.length,
  attemptCount: runs.reduce((count, run) => count + run.attempts.length, 0),
  runContext: runs.filter(({ id }) => id !== preferred?.id),
  loopStates: [...new Map(runs.map(({ loop, state }) => [loop, state]))].map(([loop, state]) => ({
    loop,
    state,
  })),
});
