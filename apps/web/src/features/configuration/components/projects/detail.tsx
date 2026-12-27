import type { Project } from "@usine/core/project";
import type { ConfigurationView } from "@usine/api/configuration";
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
import { useInstanceCan } from "~/lib/permissions";
import { useCanEditEntity } from "~/features/configuration/hooks/can-edit";

type ProjectDetailProps = {
  readonly project: Project;
  readonly configuration: ConfigurationView;
};

/**
 * A project's Settings page. A member who can edit the project gets the form of its name,
 * repositories, and lanes, then the repositories with their tags. Another member gets the name and
 * ID, the repositories, and the lanes to read.
 */
export const ProjectDetail = ({ project, configuration }: ProjectDetailProps) => {
  // Registering repositories and assigning them to projects is the instance admin's.
  const admin = useInstanceCan().createEntity.repository.allowed;
  const entity = entityKey("project", project.id);
  const editable = useCanEditEntity(entity);
  const repositories = configuration.repositories.filter(
    ({ name }) => repositoryProject(configuration, name)?.id === project.id,
  );
  return (
    <ConfigurationPage title={navigationCopy.settings} entity={entity} direct list>
      {!editable && (
        <Facts>
          <Fact label={projectCopy.name}>{project.name}</Fact>
          <Fact label={projectCopy.id}>
            <span className="font-mono text-xs">{project.id}</span>
          </Fact>
        </Facts>
      )}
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
      {!editable && (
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
      )}
    </ConfigurationPage>
  );
};
