import type { ConfigurationView } from "@usine/api/configuration";
import { useState } from "react";
import { CommandButton } from "~/components/command-palette/button";
import { CreationForm } from "~/features/configuration/components/editor/create";
import { RepositoriesTable } from "~/features/configuration/components/repositories/list";
import { DetailSection } from "~/features/configuration/components/section";
import { repositoryProject } from "~/features/configuration/lib/entities";
import { editorCopy, repositoryCount, unassignedCopy } from "~/features/configuration/strings";
import { useInstanceCan } from "~/lib/permissions";

type UnassignedRepositoriesProps = { readonly configuration: ConfigurationView };

/**
 * The registered repositories that no project has. An instance admin registers a repository
 * here, then adds it to a project in the project's Settings. Other members get the section only
 * while it lists a repository.
 */
export const UnassignedRepositories = ({ configuration }: UnassignedRepositoriesProps) => {
  // Registering repositories and assigning them to projects is the instance admin's.
  const admin = useInstanceCan().createEntity.repository.allowed;
  const [creating, setCreating] = useState(false);
  const repositories = configuration.repositories.filter(
    ({ name }) => repositoryProject(configuration, name) === undefined,
  );
  if (!admin && repositories.length === 0) return null;
  const create = editorCopy.create("repository");
  return (
    <DetailSection title={unassignedCopy.title} aside={repositoryCount(repositories.length)}>
      <p className="max-w-2xl text-muted-foreground">{unassignedCopy.description}</p>
      {repositories.length > 0 && <RepositoriesTable repositories={repositories} />}
      {admin &&
        (creating ? (
          <CreationForm kind="repository" cancel={() => setCreating(false)} />
        ) : (
          <div>
            <CommandButton command={create} variant="outline" onClick={() => setCreating(true)}>
              {create}
            </CommandButton>
          </div>
        ))}
    </DetailSection>
  );
};
