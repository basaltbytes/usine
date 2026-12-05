import type { RunId } from "@usine/core/run";
import type { RunSummaryView } from "@usine/orchestrator/operator";
import { loopShortName } from "~/lib/strings";

/** The consecutive Runs of a Task that were triggered from one Board lane, newest first. */
export interface HistoryStage {
  /** The lane's name, or the loop's short name for Runs triggered from no lane. */
  readonly name: string;
  /** Which time the Task is in this stage, from 1: 2 for a Task that came back to it once. */
  readonly pass: number;
  readonly runs: ReadonlyArray<RunSummaryView>;
}

/**
 * Groups `runs`, newest first, into stages, newest first. A stage is the consecutive Runs
 * triggered from the same lane, as `lanes` gives it by Run. A Run without a lane, such as a
 * schedule Run, is grouped by its loop.
 */
export const historyStages = (
  runs: ReadonlyArray<RunSummaryView>,
  lanes: ReadonlyMap<RunId, string | null>,
): ReadonlyArray<HistoryStage> => {
  const stages: Array<{ readonly name: string; pass: number; readonly runs: RunSummaryView[] }> =
    [];
  const passes = new Map<string, number>();
  for (const run of [...runs].reverse()) {
    const name = lanes.get(run.id) ?? loopShortName(run.loop);
    const open = stages.at(-1);
    if (open?.name === name) {
      open.runs.unshift(run);
      continue;
    }
    const pass = (passes.get(name) ?? 0) + 1;
    passes.set(name, pass);
    stages.push({ name, pass, runs: [run] });
  }
  return stages.reverse();
};
