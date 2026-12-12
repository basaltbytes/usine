import { keepPreviousData, queryOptions } from "@tanstack/react-query";
import type { PullRequestNumber } from "@usine/core/item";
import type { ProjectId } from "@usine/core/project";
import { type RepositoryName, splitRepositoryName } from "@usine/core/repository";

import { api, viewsApi } from "~/lib/api";

/** The project's full view: its board with every card's runs, its runs, and its label catalog. */
export const projectTasksQuery = (project: ProjectId) =>
  queryOptions({
    queryKey: ["project", project, "tasks"] as const,
    queryFn: () => viewsApi((client) => client.project({ params: { project } })),
    staleTime: 30_000,
    placeholderData: keepPreviousData,
    meta: {
      refreshLabel: "Tasks",
      projectId: project,
      read: { operation: "views.project", params: { project } },
    },
  });

export const taskQuery = (repository: RepositoryName, number: PullRequestNumber) => {
  const { owner, name } = splitRepositoryName(repository);
  return queryOptions({
    queryKey: ["task", repository, number] as const,
    queryFn: () =>
      viewsApi((client) => client.taskPage({ params: { owner, repository: name, item: number } })),
    staleTime: 30_000,
    meta: {
      refreshLabel: "Task",
      read: { operation: "views.taskPage", params: { owner, repository: name } },
    },
  });
};

/** Loads the complete run menu only when its history submenu opens. */
export const taskHistoryQuery = (repository: RepositoryName, number: PullRequestNumber) => {
  const { owner, name } = splitRepositoryName(repository);
  return queryOptions({
    staleTime: 30_000,
    meta: {
      refreshLabel: "Task",
      read: { operation: "views.taskHistory", params: { owner, repository: name } },
    },
    queryKey: ["task", repository, number, "history"] as const,
    queryFn: () =>
      viewsApi((client) =>
        client.taskHistory({ params: { owner, repository: name, item: number } }),
      ),
  });
};

/** Reads an issue or pull request as polling last stored it, with the first page of its entries. */
export const itemQuery = (repository: RepositoryName, number: PullRequestNumber) => {
  const { owner, name } = splitRepositoryName(repository);
  return queryOptions({
    queryKey: ["item", repository, number] as const,
    queryFn: () =>
      api((client) =>
        client.item({ params: { owner, repository: name, item: number }, query: {} }),
      ),
    staleTime: 30_000,
    meta: {
      refreshLabel: "Task",
      read: { operation: "operator.item", params: { owner, repository: name } },
    },
  });
};
