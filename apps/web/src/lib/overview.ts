import { ProjectId, repositoryProjectSlug } from "@usine/core/project";
import { queryOptions } from "@tanstack/react-query";
import { RepositoryName, canonicalRepositoryName } from "@usine/core/repository";
import type { NeedView } from "@usine/api/needs";
import type { ProjectView } from "@usine/api/overview";
import { viewsApi } from "~/lib/api";

/** The fields that name a project, which every read of a project has. */
export type ProjectIdentity = Pick<ProjectView, "id" | "name" | "repository" | "repositories">;

export const projectForRepository = <Project extends ProjectIdentity>(
  projects: ReadonlyArray<Project>,
  repository: RepositoryName,
): Project | undefined =>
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
    queryFn: () => viewsApi((client) => client.navigation()),
    staleTime: 60_000,
    meta: { refreshLabel: "Overview", read: { operation: "views.navigation" } },
  });

export const projectId = (project: ProjectIdentity): ProjectId =>
  project.id ?? ProjectId.make(repositoryProjectSlug(project.repository));

export const projectName = (project: ProjectIdentity): string => project.name ?? project.repository;

export const projectParams = (
  projects: ReadonlyArray<ProjectIdentity>,
  repository: RepositoryName,
) => {
  const project = projectForRepository(projects, repository);
  return project === undefined ? undefined : { project: projectId(project) };
};

/** Loads searchable board cards only when command search opens. */
export const searchQuery = () =>
  queryOptions({
    queryKey: ["search"] as const,
    queryFn: () => viewsApi((client) => client.overview()),
    staleTime: 60_000,
    meta: { refreshLabel: "Search", read: { operation: "views.overview" } },
  });

/** Attention reads are separate from navigation so board changes do not refresh the tray. */
export const attentionQuery = () =>
  queryOptions({
    queryKey: ["overview", "attention"] as const,
    queryFn: () => viewsApi((client) => client.attention()),
    staleTime: 30_000,
    meta: { refreshLabel: "Needs attention", read: { operation: "views.attention" } },
  });
