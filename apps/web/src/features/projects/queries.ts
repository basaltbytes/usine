import { changes } from "~/lib/query-changes";
import {
  infiniteQueryOptions,
  keepPreviousData,
  queryOptions,
  type InfiniteData,
} from "@tanstack/react-query";
import type { ProjectId } from "@usine/core/project";
import type { BoardLaneId, BoardTaskView } from "@usine/orchestrator/operator";
import { ProjectLanesWrite } from "@usine/orchestrator/operator/http";
import { api } from "~/lib/api";
import type { LaneSetupWrite } from "~/features/projects/lib/lanes";
import { laneSetupCopy } from "~/features/projects/strings";

export const projectQuery = (project: ProjectId) =>
  queryOptions({
    queryKey: ["project", project, "board"] as const,
    queryFn: () => api((client) => client.project({ params: { project } }), "board"),
    staleTime: 30_000,
    meta: {
      refreshLabel: "Board",
      projectId: project,
      changes: changes.any(changes.project(project), changes.kind("configuration")),
    },
  });

export const laneItemsQuery = (project: ProjectId, lane: BoardLaneId) =>
  infiniteQueryOptions({
    queryKey: ["project", project, "lane", lane] as const,
    initialPageParam: 0,
    queryFn: ({ pageParam }) =>
      api((client) =>
        client.boardLaneItems({ params: { project, lane }, query: { offset: pageParam } }),
      ),
    getNextPageParam: (page) => page.nextOffset ?? undefined,
    staleTime: 30_000,
    placeholderData: keepPreviousData,
    meta: {
      refreshLabel: "Board",
      projectId: project,
      changes: changes.any(changes.project(project), changes.kind("configuration")),
    },
  });

/** Subscribes to pages loaded by a column without fetching folded lanes. */
export const loadedLaneItemsQuery = (project: ProjectId, lane: BoardLaneId) =>
  queryOptions({
    queryKey: laneItemsQuery(project, lane).queryKey,
    enabled: false,
    meta: {
      refreshLabel: "Board",
      projectId: project,
      changes: changes.any(changes.project(project), changes.kind("configuration")),
    },
    select: (data: InfiniteData<{ readonly items: ReadonlyArray<BoardTaskView> }>) =>
      data.pages.flatMap(({ items }) => items),
  });

/**
 * Saves `write` as the lane map of `project` with its label declarations, against the stored
 * revision that it reads first.
 */
export const saveProjectLanes = async (project: ProjectId, write: LaneSetupWrite) => {
  const { number } = await api((client) => client.configurationHead());
  return api((client) =>
    client.replaceProjectLanes({
      params: { project },
      payload: ProjectLanesWrite.make({
        expected: number,
        message: laneSetupCopy.saveMessage,
        lanes: write.lanes,
        labels: write.labels,
      }),
    }),
  );
};
