import { boardTaskRuns, isTaskItemRun } from "@usine/api/board";
import type { Harness } from "@usine/core/agent/brain";
import { isSettledItemState } from "@usine/core/project";
import type { BoardTaskView } from "@usine/api/board";
import type { RunSummaryView } from "@usine/api/run";
import { failureMessage } from "~/lib/runs/strings";

/**
 * Returns whether the operator must resolve the failure of `run`, one of the Task's Runs: it's
 * unresolved, and the Run's Item is one of the Task's and isn't closed or merged.
 */
export const failureNeedsYou = (item: BoardTaskView, run: RunSummaryView): boolean =>
  run.failureUnresolved &&
  isTaskItemRun(item, run) &&
  !item.items.some(({ itemKey, state }) => itemKey === run.itemKey && isSettledItemState(state));

/** A failed Run that needs attention, with the message of its latest failed Attempt. */
export interface RunFailure {
  readonly run: RunSummaryView;
  readonly message: string;
}

/** Returns the newest Run whose failure needs attention, or `null`. */
export const failedRun = (
  item: BoardTaskView,
  harnessLabel: (id: Harness) => string,
): RunFailure | null => {
  const run = [...boardTaskRuns(item)]
    .reverse()
    .find((candidate) => failureNeedsYou(item, candidate));
  if (run === undefined) return null;
  const attempts = run.attempts;
  for (let index = attempts.length - 1; index >= 0; index -= 1) {
    const outcome = attempts[index]?.outcome;
    if (outcome?._tag === "Failed")
      return { run, message: failureMessage(outcome.failure, harnessLabel) };
  }
  return null;
};
