import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { RepositoryName } from "@usine/core/repository";
import type { RunId } from "@usine/core/run";
import type { NavigationView } from "@usine/api/overview";
import { Option } from "effect";
import { CopyRunId } from "~/components/runs/copy-run-id";
import {
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "~/components/ui/breadcrumb";
import { useProjectLinks } from "~/hooks/use-project-links";
import { runItem } from "~/lib/runs/item";
import { runDetailQuery } from "~/lib/runs/queries";

type RunCrumbsProps = {
  readonly runId: RunId;
  readonly overview: NavigationView;
  /** Returns the name of the Task with the item `number`, such as `Issue #481`. */
  readonly taskName: (repository: RepositoryName, number: string) => string;
};

/**
 * The breadcrumbs of a Run page after its project: the Run's Task, which links to the Task page,
 * then the Run. A Run without an Item, or one not read yet, shows the Run alone.
 */
export const RunCrumbs = ({ runId, overview, taskName }: RunCrumbsProps) => {
  const queryClient = useQueryClient();
  const projectLinks = useProjectLinks();
  const { data } = useQuery(runDetailQuery(queryClient, runId));
  const item = data === undefined ? Option.none() : runItem(data.run, overview, data.eventPayload);
  return (
    <>
      {data !== undefined &&
        Option.match(item, {
          onNone: () => null,
          onSome: ({ number }) => (
            <>
              <BreadcrumbSeparator />
              <BreadcrumbItem>
                <BreadcrumbLink
                  render={<Link {...projectLinks.task(data.run.repository, String(number))} />}
                >
                  {taskName(data.run.repository, String(number))}
                </BreadcrumbLink>
              </BreadcrumbItem>
            </>
          ),
        })}
      <BreadcrumbSeparator />
      <BreadcrumbItem>
        <BreadcrumbPage>
          <CopyRunId id={runId} quiet>
            Run
          </CopyRunId>
        </BreadcrumbPage>
      </BreadcrumbItem>
    </>
  );
};
