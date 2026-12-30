import { useInfiniteQuery } from "@tanstack/react-query";
import type { RunId } from "@usine/core/run";
import type { TaskPageView } from "@usine/api/task";
import { Option } from "effect";
import { useEffect, useRef } from "react";
import { pullRequestAt } from "~/components/item/identity";
import { Button } from "~/components/ui/button";
import { TaskMerges } from "~/features/tasks/components/history/merges";
import { Step } from "~/features/tasks/components/history/step";
import { SectionEmpty, SectionHeading } from "~/features/tasks/components/section";
import { taskRunsQuery } from "~/features/tasks/queries";
import {
  historyTitle,
  loadingRuns,
  noRuns,
  noRunsHint,
  retryRuns,
  stageHeading,
} from "~/features/tasks/strings";
import { historyStages } from "~/lib/tasks/history";

type TaskHistoryProps = {
  readonly task: TaskPageView;
  readonly openRun: (runId: RunId) => void;
};

/**
 * The Task's merges, then its Runs, newest first, grouped by the Board lane they were triggered from.
 */
export const TaskHistory = ({ task, openRun }: TaskHistoryProps) => {
  const history = useInfiniteQuery(taskRunsQuery(task));
  const runs = history.data.pages.flatMap((page) => page.runs);
  const more = useRef<HTMLDivElement | null>(null);
  // oxlint-disable-next-line usine/no-unreasoned-effect -- Observe the history sentinel intersecting the scroll container.
  useEffect(() => {
    const node = more.current;
    if (node === null || !history.hasNextPage || history.isFetchingNextPage) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some(({ isIntersecting }) => isIntersecting)) void history.fetchNextPage();
      },
      { root: node.closest<HTMLElement>(".overflow-y-auto"), rootMargin: "200px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [history.hasNextPage, history.isFetchingNextPage, history.fetchNextPage]);
  const comments = task.comments ?? [];
  const stages = historyStages(
    runs,
    new Map(task.runLanes.map(({ runId, lane }) => [runId, lane])),
  );
  const items = new Map(task.items.map((item) => [item.itemKey, item]));
  const sources = new Map(task.openings.map(({ runId, item }) => [runId, item]));
  const named = task.items.length > 1;
  return (
    <section aria-labelledby="task-history" className="flex flex-col gap-4">
      <SectionHeading id="task-history" title={historyTitle} count={task.runsTotal} />
      <TaskMerges task={task} />
      {runs.length === 0 ? (
        <SectionEmpty title={noRuns}>{noRunsHint}</SectionEmpty>
      ) : (
        <ol className="space-y-8">
          {stages.map((stage) => (
            <li key={stage.runs.at(-1)?.id}>
              <h3 className="pb-3 text-xs font-medium text-muted-foreground">
                {stageHeading(stage.name, stage.pass)}
              </h3>
              <ol className="ml-1 border-l border-border">
                {stage.runs.map((run) => (
                  <Step
                    key={run.id}
                    run={run}
                    item={named ? (items.get(run.itemKey) ?? null) : null}
                    source={sources.get(run.id) ?? null}
                    pushes={task.attemptChanges.filter(
                      ({ runId, base, head }) => runId === run.id && base !== head,
                    )}
                    comments={comments.filter(({ runId }) => runId === run.id)}
                    opened={Option.getOrNull(
                      Option.filter(
                        Option.flatMap(Option.fromNullishOr(run.pullRequestUrl), (url) =>
                          pullRequestAt(url, task.items),
                        ),
                        ({ number }) => number !== items.get(run.itemKey)?.number,
                      ),
                    )}
                    openRun={openRun}
                  />
                ))}
              </ol>
            </li>
          ))}
        </ol>
      )}
      <div ref={more} aria-hidden="true" />
      {history.isFetchingNextPage && <p role="status">{loadingRuns}</p>}
      {history.isError && (
        <Button
          type="button"
          variant="text-link"
          size="text"
          onClick={() => void history.refetch()}
        >
          {retryRuns}
        </Button>
      )}
    </section>
  );
};
