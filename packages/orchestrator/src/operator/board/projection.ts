import { LoopName } from "@usine/core/loop";
import { isSettledItemState } from "@usine/config/board";
import { RunStateTag, RunSummaryView } from "@usine/api/run";
import { BoardItemLink, BoardTaskView } from "@usine/api/board";

/** Returns the retained card summaries in run-opening order. Full history is on task detail. */
export const boardTaskRuns = (
  task: Pick<BoardTaskView, "run" | "runContext">,
): ReadonlyArray<RunSummaryView> =>
  [...task.runContext, ...(task.run === null ? [] : [task.run])].sort(
    (a, b) => a.openedAt.localeCompare(b.openedAt) || a.id.localeCompare(b.id),
  );

/** Summarizes task history while retaining runs that affect current actions and status. */
export const boardRunSummary = (
  runs: ReadonlyArray<RunSummaryView>,
  preferred: RunSummaryView | null,
  items: ReadonlyArray<BoardItemLink>,
  attentionRuns: ReadonlySet<RunSummaryView["id"]> = new Set(),
) => {
  const settled = new Set(
    items.filter(({ state }) => isSettledItemState(state)).map(({ itemKey }) => itemKey),
  );
  const latest = runs.at(-1);
  const retained = new Map(
    runs
      .filter(
        (run) =>
          attentionRuns.has(run.id) ||
          run.id === latest?.id ||
          run.canCancel ||
          (run.canResolveFailure && !settled.has(run.itemKey)),
      )
      .map((run) => [run.id, run]),
  );
  if (preferred !== null) retained.set(preferred.id, preferred);
  const newestFirst = [...runs].reverse();
  const contextualRuns = [...retained.values()];
  for (const run of contextualRuns) {
    const source = newestFirst.find(({ handoff }) => handoff?.fixRunId === run.id);
    if (source !== undefined) retained.set(source.id, source);
  }
  const states = new Map<LoopName, RunStateTag>();
  for (const { loop, state } of runs) states.set(loop, state);
  return {
    run: runs.find(({ id }) => id === preferred?.id) ?? preferred,
    runCount: runs.length,
    attemptCount: runs.reduce((count, run) => count + run.attempts.length, 0),
    runContext: [...retained.values()].filter(({ id }) => id !== preferred?.id),
    loopStates: [...states].map(([loop, state]) => ({ loop, state })),
  };
};
