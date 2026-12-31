import { isOpenTag } from "@usine/core/run/state";
import { LoopName } from "@usine/core/loop";
import { isSettledItemState } from "@usine/config/board";
import { type RunStateView, RunSummaryView } from "@usine/api/run";
import { BoardItemLink, isTaskItemRun } from "@usine/api/board";

/**
 * Summarizes task history while retaining runs that affect current actions and status. A run on an
 * item outside `items`, which opened one of the task's issues, is retained in three cases: while it
 * is open, as `preferred`, or if it handed off to another retained run. The task of its own item
 * shows its failure.
 */
export const boardRunSummary = (
  runs: ReadonlyArray<RunSummaryView>,
  preferred: RunSummaryView | null,
  items: ReadonlyArray<BoardItemLink>,
  attentionRuns: ReadonlySet<RunSummaryView["id"]> = new Set(),
) => {
  const settled = new Set(
    items.filter(({ state }) => isSettledItemState(state)).map(({ itemKey }) => itemKey),
  );
  const own = runs.filter((run) => isTaskItemRun({ items }, run));
  const latest = own.at(-1);
  const retained = new Map(
    runs
      .filter(
        (run) =>
          isOpenTag(run.state._tag) ||
          (own.includes(run) &&
            (attentionRuns.has(run.id) ||
              run.id === latest?.id ||
              (run.failureUnresolved && !settled.has(run.itemKey)))),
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
  const states = new Map<LoopName, RunStateView>();
  for (const { loop, state } of runs) states.set(loop, state);
  return {
    run: runs.find(({ id }) => id === preferred?.id) ?? preferred,
    runCount: runs.length,
    attemptCount: runs.reduce((count, run) => count + run.attempts.length, 0),
    runContext: [...retained.values()].filter(({ id }) => id !== preferred?.id),
    loopStates: [...states].map(([loop, state]) => ({ loop, state })),
  };
};
