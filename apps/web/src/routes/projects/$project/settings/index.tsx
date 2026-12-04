import { createFileRoute } from "@tanstack/react-router";
import { missingProjectDescription, ProjectNotFound } from "~/components/project-not-found";
import {
  ConfigurationPending,
  ConfigurationUnavailable,
} from "~/features/configuration/configuration.page";
import { useConfiguredProject } from "~/features/configuration/hooks/configured-project";
import { configurationQuery } from "~/lib/configuration/queries";
import { ProjectDetail } from "~/features/configuration/components/projects/detail";

const Settings = () => {
  const { project: id } = Route.useParams();
  const { configuration, project } = useConfiguredProject(id);
  return project === undefined ? (
    <ProjectNotFound description={missingProjectDescription(id)} />
  ) : (
    <ProjectDetail project={project} configuration={configuration} />
  );
};

export const Route = createFileRoute("/projects/$project/settings/")({
  loader: ({ context }) => context.queryClient.ensureQueryData(configurationQuery()),
  pendingComponent: ConfigurationPending,
  errorComponent: ConfigurationUnavailable,
  component: Settings,
});
