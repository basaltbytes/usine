import type { QueryClient } from "@tanstack/react-query";
import type { FactoryOverview } from "@usine/api/overview";
import { projectQuery } from "~/features/projects/queries";
import { attentionQuery, overviewQuery, projectId } from "~/lib/overview";
import { projectTasksQuery } from "~/lib/tasks/queries";
import { attentionView, navigationView, projectBoardView } from "~/lib/testing/views";

/**
 * Caches every view of `overview` in `client` as the shell's reads answer them: navigation,
 * attention, and each project's board page and whole project.
 */
export const seedViews = (client: QueryClient, overview: FactoryOverview) => {
  client.setQueryData(overviewQuery().queryKey, navigationView(overview));
  client.setQueryData(attentionQuery().queryKey, attentionView(overview));
  for (const project of overview.projects) {
    client.setQueryData(projectQuery(projectId(project)).queryKey, projectBoardView(project));
    client.setQueryData(projectTasksQuery(projectId(project)).queryKey, project);
  }
};
