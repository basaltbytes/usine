import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { PullRequestNumber } from "@usine/core/item";
import { type CommitSha, splitRepositoryName } from "@usine/core/repository";
import { TaskItemView, TaskPageView } from "@usine/api/task";
import { Array as EffectArray } from "effect";
import { mergeCheckKey } from "~/features/tasks/queries";
import { api } from "~/lib/api";
import { taskQuery } from "~/lib/tasks/queries";

interface MergeVariables {
  readonly pullRequest: PullRequestNumber;
  /** The head the page shows; the server refuses the merge when the pull request moved since. */
  readonly head: CommitSha;
}

/**
 * Merges a pull request of `task`. On success, marks it merged in the cached task, then refetches
 * the task, board, and merge checks; the mutation stays pending until the refetch ends. A refused
 * merge refetches the merge checks, so the buttons name the new reason.
 */
export const useMergePullRequest = (task: TaskPageView) => {
  const queryClient = useQueryClient();
  const { owner, name } = splitRepositoryName(task.repository);
  const key = taskQuery(task.repository, task.number).queryKey;
  const refreshChecks = () => queryClient.invalidateQueries({ queryKey: mergeCheckKey });
  return useMutation({
    mutationFn: ({ pullRequest, head }: MergeVariables) =>
      api((client) =>
        client.mergePullRequest({
          params: { owner, repository: name, item: pullRequest },
          payload: { head },
        }),
      ),
    onSuccess: async (merged) => {
      queryClient.setQueryData(key, (current) =>
        current === undefined
          ? current
          : TaskPageView.make({
              ...current,
              items: EffectArray.map(current.items, (item) =>
                item.kind === "pr" && item.number === merged.pullRequest
                  ? TaskItemView.make({ ...item, state: "pr-merged" })
                  : item,
              ),
            }),
      );
      await Promise.all([
        queryClient.invalidateQueries({
          predicate: (query) =>
            ["Task", "Runs", "Board", "Tasks"].includes(query.meta?.refreshLabel ?? ""),
        }),
        refreshChecks(),
      ]);
    },
    onError: refreshChecks,
  });
};

export type MergePullRequest = ReturnType<typeof useMergePullRequest>;
