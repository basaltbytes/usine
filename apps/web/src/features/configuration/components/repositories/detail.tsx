import { useCanEditEntity } from "~/features/configuration/hooks/can-edit";
import { entityKey, repositoryProject } from "~/features/configuration/lib/entities";
import type { ConfigurationView } from "@usine/orchestrator/operator";
import { LabelBadge } from "~/components/label-badge";
import { RepositoryMark } from "~/components/repository-mark";
import { LabelStanding } from "~/features/configuration/components/repositories/label-standing";
import { RepositoryFacts } from "~/features/configuration/components/repositories/facts";
import {
  ConfigurationPage,
  DetailColumns,
  DetailSection,
  Missing,
  Unset,
} from "~/features/configuration/components/section";

type RepositoryDetailProps = {
  readonly owner: string;
  readonly name: string;
  readonly configuration: ConfigurationView;
};

/**
 * A repository's page. A member who can edit the repository gets the form of its tags, then its
 * project, its loops, and its labels. Another member reads the tags with them.
 */
export const RepositoryDetail = ({ owner, name, configuration }: RepositoryDetailProps) => {
  const full = `${owner}/${name}`;
  const repository = configuration.repositories.find(
    (candidate) => candidate.name.toLowerCase() === full.toLowerCase(),
  );
  const editable = useCanEditEntity(entityKey("repository", repository?.name ?? full));
  if (repository === undefined)
    return (
      <ConfigurationPage entity={entityKey("repository", full)} title={full} direct>
        <Missing title="Repository not registered">
          The configuration has no repository {full}.
        </Missing>
      </ConfigurationPage>
    );
  return (
    <ConfigurationPage
      entity={entityKey("repository", repository.name)}
      title={repository.name}
      leading={<RepositoryMark repository={repository.name} size="title" />}
      direct
    >
      <DetailColumns
        facts={
          <RepositoryFacts
            repository={repository}
            project={repositoryProject(configuration, repository.name)}
            tags={!editable}
          />
        }
      >
        <DetailSection title="Labels usine creates" aside="The declared labels">
          {repository.declaredLabels.length === 0 ? (
            <p className="text-muted-foreground">No declared labels</p>
          ) : (
            <ul className="flex flex-col gap-2">
              {repository.declaredLabels.map((label) => (
                <li key={label.name} className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <LabelBadge name={label.name} label={label} />
                  <span className="text-xs">
                    {label.onGitHub === true && label.failure === null ? (
                      <Unset>On GitHub</Unset>
                    ) : (
                      <LabelStanding label={label} />
                    )}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </DetailSection>
      </DetailColumns>
    </ConfigurationPage>
  );
};
