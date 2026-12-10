import { changes } from "~/lib/query-changes";
import { ProjectId, repositoryProjectSlug } from "@usine/core/project";
import { queryOptions } from "@tanstack/react-query";
import { RepositoryName, canonicalRepositoryName } from "@usine/core/repository";
import { problemRepositories } from "~/lib/github-access";
import type { NeedView } from "@usine/api/needs";
import type { ProjectView } from "@usine/api/overview";
import { api } from "~/lib/api";
import { needCopy } from "~/lib/needs-you/strings";

export const projectForRepository = (
  projects: ReadonlyArray<ProjectView>,
  repository: RepositoryName,
): ProjectView | undefined =>
  projects.find((project) =>
    [project.repository, ...project.repositories].some(
      (member) => canonicalRepositoryName(member) === canonicalRepositoryName(repository),
    ),
  );

/**
 * Returns the count of Needs you entries per Project; entries without a Project are omitted. A
 * GitHub access entry that names no repository, and the GitHub token entry, count for every
 * Project, because they stop polling them all.
 */
export const needsYouByProject = (
  needs: ReadonlyArray<NeedView>,
  projects: ReadonlyArray<ProjectView>,
): ReadonlyMap<ProjectId, number> => {
  const counts = new Map<ProjectId, number>();
  const every = projects.map(({ repository }) => repository);
  for (const need of needs) {
    const named = need._tag === "GitHubAccessNeed" ? problemRepositories(need.problem) : [];
    const repositories =
      need._tag === "UnresponsiveWorkerNeed"
        ? need.attempts.map(({ repository }) => repository)
        : need._tag === "GitHubAccessNeed"
          ? named.length === 0
            ? every
            : named
          : need._tag === "GitHubTokenNeed"
            ? every
            : // Only the repository is read, so the harness label doesn't matter.
              [needCopy(need, (harness) => harness).repository];
    const affected = new Set(
      repositories.flatMap((repository) => {
        const project =
          repository === null ? undefined : projectForRepository(projects, repository);
        return project === undefined ? [] : [projectId(project)];
      }),
    );
    for (const project of affected) counts.set(project, (counts.get(project) ?? 0) + 1);
  }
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
