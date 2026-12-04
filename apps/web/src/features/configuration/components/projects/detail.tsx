import type { Project } from "@usine/config/project";
import type { ConfigurationView } from "@usine/orchestrator/operator";
import { RepositoriesTable } from "~/features/configuration/components/repositories/list";
import {
  ConfigurationPage,
  DetailSection,
  Fact,
  Facts,
  Unset,
} from "~/features/configuration/components/section";
import { entityKey, repositoryProject } from "~/features/configuration/lib/entities";
import { projectCopy, repositoryCount } from "~/features/configuration/strings";
import { navigationCopy } from "~/lib/configuration/strings";
import { useCan } from "~/lib/permissions";

type ProjectDetailProps = {
  readonly project: Project;
  readonly configuration: ConfigurationView;
};

/**
 * A project's Settings page: its name and ID, its repositories with their tags, and its lanes.
 * Edit changes the name, the repositories, and the lanes.
 */
export const ProjectDetail = ({ project, configuration }: ProjectDetailProps) => {
  const admin = useCan("admin");
  const repositories = configuration.repositories.filter(
    ({ name }) => repositoryProject(configuration, name)?.id === project.id,
  );
  return (
    <ConfigurationPage title={navigationCopy.settings} entity={entityKey("project", project.id)}>
      <Facts>
        <Fact label={projectCopy.name}>{project.name}</Fact>
        <Fact label={projectCopy.id}>
          <span className="font-mono text-xs">{project.id}</span>
        </Fact>
      </Facts>
      <DetailSection title={projectCopy.repositories} aside={repositoryCount(repositories.length)}>
        {repositories.length === 0 ? (
          <p>
            <Unset>{projectCopy.noRepositories}</Unset>
          </p>
        ) : (
          <RepositoriesTable repositories={repositories} />
        )}
        {admin && <p className="max-w-2xl text-muted-foreground">{projectCopy.addRepository}</p>}
      </DetailSection>
      <DetailSection title={projectCopy.lanes}>
        <ol className="space-y-2">
          {project.lanes.map((lane) => (
            <li key={lane.name} className="flex flex-wrap gap-2">
              <span>{lane.name}</span>
              <span className="text-muted-foreground">
                {lane.sources
                  .map((source) => ("label" in source ? source.label : source.state))
                  .join(", ")}
              </span>
            </li>
          ))}
        </ol>
      </DetailSection>
    </ConfigurationPage>
  );
};
