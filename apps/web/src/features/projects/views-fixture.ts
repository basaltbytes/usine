import type { QueryClient } from "@tanstack/react-query";
import type { FactoryOverview } from "@usine/api/overview";
import { projectQuery } from "~/features/projects/queries";
import { projectId } from "~/lib/overview";
import { projectTasksQuery } from "~/lib/tasks/queries";
import { seedShell } from "~/lib/testing/shell";
import { projectBoardView } from "~/lib/testing/views";

/**
 * Caches every view of `overview` in `client` as the shell's reads answer them: navigation,
 * attention, and each project's board page and whole project.
 */
export const seedViews = (client: QueryClient, overview: FactoryOverview) => {
  seedShell(client, overview);
  for (const project of overview.projects) {
    client.setQueryData(projectQuery(projectId(project)).queryKey, projectBoardView(project));
    client.setQueryData(projectTasksQuery(projectId(project)).queryKey, project);
  }
};
