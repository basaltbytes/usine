import type { Harness } from "@usine/core/agent/brain";
import { isOpenTag } from "@usine/core/run/state";
import type { BoardLaneView, BoardTaskView, LabelView } from "@usine/api/board";
import type { RunSummaryView } from "@usine/api/run";
import { failedRun, failureNeedsYou } from "~/lib/projects/failure";

export type LabelCatalog = ReadonlyMap<string, LabelView>;

/**
 * Returns whether `run` is open. A Run in a state that this client doesn't know is open until it
 * has closed.
 */
const isOpenRun = (run: RunSummaryView): boolean =>
  run.state._tag === "Unknown" ? run.closedAt === null : isOpenTag(run.state._tag);

/** Returns the card's Run: an open Run or a failed Run that needs the operator, else `null`. */
export const currentRun = (item: BoardTaskView): RunSummaryView | null => {
  const run = item.run;
  return run !== null && (isOpenRun(run) || failureNeedsYou(item, run)) ? run : null;
};

/** Returns when the Run opened while it waits, when the current Attempt started while it runs, or
 * when the last Attempt ended once it failed. Returns `null` if that time is not recorded. */
export const runLineSince = (run: RunSummaryView): string | null => {
  const last = run.attempts.at(-1);
  switch (run.state._tag) {
    case "Pending":
    case "Waiting":
    case "Queued":
      return run.openedAt;
    case "Running":
      return last !== undefined && last.outcome === null ? last.startedAt : null;
    case "AwaitingCi":
    case "Failed":
      return last?.endedAt ?? null;
    case "HandedOff":
    case "Succeeded":
    case "Canceled":
    case "Unknown":
      return null;
  }
};

/** Returns the failure message of the newest Run that needs attention, or `null`. */
export const itemFailure = (
  item: BoardTaskView,
  harnessLabel: (id: Harness) => string,
): string | null => failedRun(item, harnessLabel)?.message ?? null;

/** Returns the card's labels without the lane's own labels. */
export const cardLabels = (item: BoardTaskView, lane: BoardLaneView): ReadonlyArray<string> => {
  const own = new Set<string>(lane._tag === "WritableBoardLane" ? lane.labels : []);
  for (const source of lane.sources) if ("label" in source) own.add(source.label);
  return item.labels.filter((label) => !own.has(label));
};
