import { loopParams } from "~/lib/configuration/loops";
import type { Project } from "@usine/config/project";
import { projectCopy } from "~/features/configuration/strings";
import { Link } from "@tanstack/react-router";
import type { RepositoryConfigurationView } from "@usine/orchestrator/operator";
import { Fact, Facts, Unset } from "~/features/configuration/components/section";

type RepositoryFactsProps = {
  readonly repository: RepositoryConfigurationView;
  readonly project: Project | undefined;
  /** Whether the tags are listed; false on a page whose form has them as a field. */
  readonly tags: boolean;
};

export const RepositoryFacts = ({ repository, project, tags }: RepositoryFactsProps) => (
  <Facts>
    <Fact label={projectCopy.project}>
      {project === undefined ? (
        <Unset>{projectCopy.unassignedProject}</Unset>
      ) : (
        <Link
          to="/projects/$project/settings"
          params={{ project: project.id }}
          className="text-primary hover:underline"
        >
          {project.name}
        </Link>
      )}
    </Fact>
    {project !== undefined && (
      <Fact label="Board">
        <Link
          to="/projects/$project"
          params={{ project: project.id }}
          className="text-primary hover:underline"
        >
          {projectCopy.board}
        </Link>
      </Fact>
    )}
    {tags && (
      <Fact label="Tags">
        {repository.tags.length === 0 ? <Unset>None</Unset> : repository.tags.join(", ")}
      </Fact>
    )}
    <Fact label="Loops">
      {repository.loops.length === 0 ? (
        <Unset>Not selected by any loop</Unset>
      ) : (
        <ul className="flex flex-col gap-0.5">
          {repository.loops.map((loop) => (
            <li key={loop}>
              <Link
                to="/projects/$project/loops/$loop"
                params={loopParams(loop, project?.id ?? "")}
                className="text-primary hover:underline"
              >
                {loop}
              </Link>
            </li>
          ))}
        </ul>
      )}
    </Fact>
  </Facts>
);
