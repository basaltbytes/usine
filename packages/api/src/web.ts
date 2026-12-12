import type { ProjectId } from "@usine/core/project";
import type { RepositoryName } from "@usine/core/repository";

const errorQuery = (error?: string) =>
  error === undefined ? "" : `?error=${encodeURIComponent(error)}`;

/** Paths the server opens in the web UI. The fragment keeps the link token out of HTTP requests. */
export const WebRoutes = {
  home: () => "/",
  signIn: ({ link, error }: { link?: string; error?: string }) =>
    `/sign-in${errorQuery(error)}${link === undefined ? "" : "#link=" + encodeURIComponent(link)}`,
  setup: ({ error }: { error?: string }) => `/setup${errorQuery(error)}`,
  taskPage: (
    {
      project,
      repository,
      number,
    }: { project: ProjectId; repository: RepositoryName; number: number },
    tab: "walkthrough",
  ) =>
    `/projects/${encodeURIComponent(project)}/tasks/${number}?${new URLSearchParams({ repository, tab })}`,
};
