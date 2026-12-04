import { createFileRoute } from "@tanstack/react-router";
import { missingProjectDescription, ProjectNotFound } from "~/components/project-not-found";
import {
  ConfigurationPending,
  ConfigurationUnavailable,
} from "~/features/configuration/configuration.page";
import { useConfiguredProject } from "~/features/configuration/hooks/configured-project";
import { configurationQuery } from "~/lib/configuration/queries";
import { RepositoryDetail } from "~/features/configuration/components/repositories/detail";

const Repository = () => {
  const { project: id, owner, repo } = Route.useParams();
  const { configuration, project } = useConfiguredProject(id);
  return project === undefined ? (
    <ProjectNotFound description={missingProjectDescription(id)} />
  ) : (
    <RepositoryDetail owner={owner} name={repo} configuration={configuration} />
  );
};

export const Route = createFileRoute("/projects/$project/settings/repositories/$owner/$repo")({
  loader: ({ context }) => context.queryClient.ensureQueryData(configurationQuery()),
  pendingComponent: ConfigurationPending,
  errorComponent: ConfigurationUnavailable,
  component: Repository,
});
