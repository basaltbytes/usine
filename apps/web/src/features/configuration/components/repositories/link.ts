import { linkOptions } from "@tanstack/react-router";
import { splitRepositoryName } from "@usine/core/repository";
import type { RepositoryName } from "@usine/core/repository";

/**
 * Returns the link to the page of `repository`: under the Settings of `project`, or under the
 * instance's Settings for a repository without a project.
 */
export const repositoryLink = (repository: RepositoryName, project: string | undefined) => {
  const { owner, name: repo } = splitRepositoryName(repository);
  return project === undefined
    ? linkOptions({
        to: "/configuration/settings/repositories/$owner/$repo",
        params: { owner, repo },
      })
    : linkOptions({
        to: "/projects/$project/settings/repositories/$owner/$repo",
        params: { project, owner, repo },
      });
};
