import { changes } from "~/lib/query-changes";
import { ProjectId, repositoryProjectSlug } from "@usine/core/project";
import { queryOptions } from "@tanstack/react-query";
import { RepositoryName, canonicalRepositoryName } from "@usine/core/repository";
import type { NeedView } from "@usine/api/needs";
import type { ProjectView } from "@usine/api/overview";
import { api } from "~/lib/api";

export const projectForRepository = (
  projects: ReadonlyArray<ProjectView>,
  repository: RepositoryName,
): ProjectView | undefined =>
  projects.find((project) =>
    [project.repository, ...project.repositories].some(
      (member) => canonicalRepositoryName(member) === canonicalRepositoryName(repository),
    ),
  );

/** Returns the number of `needs` that list each project; a need that lists none isn't counted. */
export const projectNeedCounts = (
  needs: ReadonlyArray<NeedView>,
): ReadonlyMap<ProjectId, number> => {
  const counts = new Map<ProjectId, number>();
  for (const project of needs.flatMap(({ projects }) => projects))
    counts.set(project, (counts.get(project) ?? 0) + 1);
  return counts;
};

/** Navigation and attention data; boards and histories have separate queries. */
export const overviewQuery = () =>
  queryOptions({
    queryKey: ["overview"] as const,
    queryFn: () => api((client) => client.overview(), "shell"),
    staleTime: 60_000,
    meta: { refreshLabel: "Overview", changes: changes.kind("navigation", "configuration") },
  });

export const projectId = (project: ProjectView): ProjectId =>
  project.id ?? ProjectId.make(repositoryProjectSlug(project.repository));

export const projectName = (project: ProjectView): string => project.name ?? project.repository;

export const projectParams = (projects: ReadonlyArray<ProjectView>, repository: RepositoryName) => {
  const project = projectForRepository(projects, repository);
  return project === undefined ? undefined : { project: projectId(project) };
};

/** Loads searchable board cards only when command search opens. */
export const searchQuery = () =>
  queryOptions({
    queryKey: ["search"] as const,
    queryFn: () => api((client) => client.overview(), "full"),
    staleTime: 60_000,
    meta: {
      refreshLabel: "Search",
      changes: changes.kind("project", "configuration", "navigation"),
    },
  });

/** Attention reads are separate from navigation so board changes do not refresh the tray. */
export const attentionQuery = () =>
  queryOptions({
    queryKey: ["overview", "attention"] as const,
    queryFn: () => api((client) => client.overview(), "attention"),
    staleTime: 30_000,
    meta: { refreshLabel: "Needs attention", changes: changes.kind("attention") },
  });
