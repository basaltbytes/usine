import { createFileRoute } from "@tanstack/react-router";
import { InstanceScope, permits } from "@usine/core/access";
import { missingProjectDescription, ProjectNotFound } from "~/components/project-not-found";
import {
  ConfigurationPending,
  ConfigurationUnavailable,
} from "~/features/configuration/configuration.page";
import { useConfiguredProject } from "~/features/configuration/hooks/configured-project";
import { configurationQuery } from "~/lib/configuration/queries";
import { ProjectAccess } from "~/features/configuration/access.page";
import { grantsQuery } from "~/lib/conversations/queries";
import { membersQuery } from "~/lib/members/queries";
import { sessionQuery } from "~/lib/permissions";

const Access = () => {
  const { project: id } = Route.useParams();
  const { configuration, project } = useConfiguredProject(id);
  return project === undefined ? (
    <ProjectNotFound description={missingProjectDescription(id)} />
  ) : (
    <ProjectAccess configuration={configuration} project={project} />
  );
};

export const Route = createFileRoute("/projects/$project/access/")({
  loader: async ({ context: { queryClient } }) => {
    const { permissions } = await queryClient.ensureQueryData(sessionQuery());
    await Promise.all([
      queryClient.ensureQueryData(configurationQuery()),
      queryClient.ensureQueryData(grantsQuery()),
      // Only an instance admin reads the members, whom the role bindings name.
      permits(permissions, "admin", InstanceScope.make())
        ? queryClient.ensureQueryData(membersQuery())
        : undefined,
    ]);
  },
  pendingComponent: ConfigurationPending,
  errorComponent: ConfigurationUnavailable,
  component: Access,
});
