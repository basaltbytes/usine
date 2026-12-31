import type { PoolDescriptor } from "@usine/core/agent/pool";
import { IssueNumber, type ItemKey, type ItemRef } from "@usine/core/item";
import type { RepositoryName } from "@usine/core/repository";
import type { RunId } from "@usine/core/run";
import type { RunStoreError } from "@usine/engine/engine";
import type { ItemProjection } from "@usine/engine/item-projection";
import { ItemRunHistory, type RunReader, type RunSummary } from "@usine/engine/run-reader";
import { issueStreamName } from "@usine/github/items";
import { TaskOpeningView } from "@usine/api/board";
import type { RunSummaryView, RunUsageView } from "@usine/api/run";
import { DateTime, Effect } from "effect";
import { runUsageSource, taskHistoryUsage, taskUsage } from "../operator/usage/projection.ts";

/** The Run that opened an issue, as the issue's Task counts it. */
export interface IssueOpening {
  readonly run: RunSummaryView;
  /** The Item that the Run worked on. */
  readonly item: ItemRef;
  /** The Run's totals, as the history of the issue it opened. */
  readonly history: ItemRunHistory;
}

/** The opening Run of each issue that a Run opened, by the issue's key. */
export type IssueOpenings = ReadonlyMap<ItemKey, IssueOpening>;

const openingHistory = (
  issue: ItemKey,
  summary: RunSummary,
  view: RunSummaryView,
): ItemRunHistory => {
  const { durationMillis, unmeasured, runningSince } = taskUsage([], [view], new Map());
  const openedAt = DateTime.formatIso(summary.run.openedAt);
  return ItemRunHistory.make({
    itemKey: issue,
    runCount: 1,
    attemptCount: summary.attempts.length,
    durationMillis,
    unmeasured,
    runningSince,
    loops: [
      {
        loop: summary.run.loop,
        state: summary.run.state,
        firstOpenedAt: openedAt,
        firstRunId: summary.run.id,
        latestOpenedAt: openedAt,
        latestRunId: summary.run.id,
      },
    ],
    // The Run's pull request belongs to the Item it worked on, so it doesn't link the issue.
    pullRequestUrls: [],
    issues: [],
    usageSources: [runUsageSource(summary)],
  });
};

/** Reads the Runs that opened the issues of `items`, with their Items named by `describe`. */
export const readOpenings = Effect.fn("Board.readOpenings")(function* (
  reader: RunReader["Service"],
  repository: RepositoryName,
  items: ReadonlyArray<ItemProjection>,
  view: (summary: RunSummary) => RunSummaryView,
  describe: (run: RunSummaryView) => Effect.Effect<ItemRef, RunStoreError>,
) {
  yield* Effect.annotateCurrentSpan({ repository });
  const issues = items.flatMap(({ stream, itemKey, ordinal }) =>
    stream === issueStreamName ? [{ itemKey, number: IssueNumber.make(ordinal) }] : [],
  );
  const opening = yield* reader.openingRuns(
    repository,
    issues.map(({ number }) => number),
  );
  const entries = yield* Effect.forEach(
    issues.flatMap(({ itemKey, number }) => {
      const summary = opening.get(number);
      return summary === undefined ? [] : [{ itemKey, summary }];
    }),
    ({ itemKey, summary }) => {
      const run = view(summary);
      return Effect.map(describe(run), (item): readonly [ItemKey, IssueOpening] => [
        itemKey,
        { run, item, history: openingHistory(itemKey, summary, run) },
      ]);
    },
    { concurrency: 4 },
  );
  yield* Effect.logDebug("Read the Runs that opened the Board's issues", {
    repository,
    issues: issues.length,
    opened: entries.length,
  });
  return new Map(entries);
});

/**
 * Returns the openings that a Task with the Items `members` counts besides its Items' Runs, in the
 * order of `members`. A Run that worked on one of `members` is among those Runs already, and a Run
 * that opened several of them counts once.
 */
export const taskOpenings = (
  members: ReadonlyArray<ItemKey>,
  openings: IssueOpenings,
): ReadonlyArray<IssueOpening> => {
  const own = new Set(members);
  const counted = new Map<RunId, IssueOpening>();
  for (const member of members) {
    const opening = openings.get(member);
    if (opening === undefined || own.has(opening.run.itemKey) || counted.has(opening.run.id))
      continue;
    counted.set(opening.run.id, opening);
  }
  return [...counted.values()];
};

/** Returns the views of a Task's `openings`, each with its Run's usage per pool of `pools`. */
export const taskOpeningViews = (
  openings: ReadonlyArray<IssueOpening>,
  pools: ReadonlyArray<PoolDescriptor>,
  usage: ReadonlyMap<RunId, RunUsageView>,
): ReadonlyArray<TaskOpeningView> =>
  openings.map(({ run, item, history }) =>
    TaskOpeningView.make({
      runId: run.id,
      item,
      usage: taskHistoryUsage(pools, [history], usage),
    }),
  );
