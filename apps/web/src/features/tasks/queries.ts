import type { ItemNumber } from "@usine/core/item";
import type { CommitSha, RepositoryName } from "@usine/core/repository";
import type { CommitRangeFilesQuery, PullRequestFilesQuery } from "@usine/core/files";
import { changes } from "~/lib/query-changes";
import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";
import type { ProjectId } from "@usine/core/project";
import type { RunId } from "@usine/core/run";
import type { StepOutputName } from "@usine/core/step/output";
import { splitRepositoryName } from "@usine/core/repository";
import type { TaskView } from "@usine/api/task";
import { api } from "~/lib/api";

export const taskRunsQuery = (task: TaskView) => {
  const { owner, name: repository } = splitRepositoryName(task.repository);
  return infiniteQueryOptions({
    queryKey: ["task", task.repository, task.number, "runs"] as const,
    initialPageParam: 0,
    queryFn: ({ pageParam }) =>
      api((client) =>
        client.taskRuns({
          params: { owner, repository, item: task.number },
          query: { offset: pageParam },
        }),
      ),
    getNextPageParam: (page) => page.nextOffset ?? undefined,
    initialData: {
      pages: [
        {
          runs: task.runs,
          total: task.runsTotal ?? task.runs.length,
          nextOffset:
            task.runsTotal !== undefined && task.runsTotal > task.runs.length
              ? task.runs.length
              : null,
        },
      ],
      pageParams: [0],
    },
    staleTime: 30_000,
    meta: {
      refreshLabel: "Runs",
      changes: changes.any(
        changes.repository(task.repository),
        changes.item(task.items.map(({ itemKey }) => itemKey)),
      ),
    },
  });
};

/**
 * Reads a run's step output. Its content never changes, so it stays fresh for the page's life and
 * is apart from the polled task query.
 */
export const stepOutputQuery = (runId: RunId, name: StepOutputName) =>
  queryOptions({
    queryKey: ["step-output", runId, name] as const,
    queryFn: () => api((client) => client.runOutput({ params: { runId, name } })),
    staleTime: Infinity,
  });

export const pullRequestFilesQuery = (
  project: ProjectId,
  repository: RepositoryName,
  item: ItemNumber,
  selection: PullRequestFilesQuery | CommitRangeFilesQuery,
) =>
  queryOptions({
    queryKey: ["pull-request-files", project, repository, item, selection] as const,
    queryFn: () =>
      api(
        (client) =>
          client.pullRequestFiles({ params: { project, repository, item }, query: selection }),
        "full",
      ),
    staleTime: "static",
    gcTime: Infinity,
  });

/** The key prefix of every merge check. */
export const mergeCheckKey = ["merge-check"] as const;

/**
 * Asks GitHub whether usine would merge the pull request now at `head`, the head the page shows;
 * a head that moved since is a refusal. Refetches with the task.
 */
export const mergeCheckQuery = (repository: RepositoryName, item: ItemNumber, head: CommitSha) => {
  const { owner, name } = splitRepositoryName(repository);
  return queryOptions({
    queryKey: [...mergeCheckKey, repository, item, head] as const,
    queryFn: () =>
      api((client) =>
        client.mergeCheck({ params: { owner, repository: name, item }, query: { head } }),
      ),
    staleTime: 30_000,
    meta: { refreshLabel: "Merge check", changes: changes.repository(repository) },
  });
};
