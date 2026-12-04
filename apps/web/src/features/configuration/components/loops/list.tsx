import type { Project } from "@usine/config/project";
import type { ConfigurationView } from "@usine/orchestrator/operator";
import { ErrorAlert } from "~/components/error-alert";
import { Table, TableBody, TableHead, TableHeader, TableRow } from "~/components/ui/table";
import { LoopRow } from "~/features/configuration/components/loops/row";
import { QuarantinedRow } from "~/features/configuration/components/loops/quarantined-row";
import { ListEmpty } from "~/features/configuration/components/list-empty";
import { ConfigurationPage } from "~/features/configuration/components/section";
import { projectLoops, projectQuarantined } from "~/features/configuration/lib/flow/graph";
import { usePauseLoop } from "~/features/configuration/queries";
import { LoopsViewSwitch } from "./view-switch";
import { flowCopy, loopCounts } from "~/features/configuration/strings";
import { navigationCopy } from "~/lib/configuration/strings";

export type PauseLoop = ReturnType<typeof usePauseLoop>;

type LoopsListProps = {
  readonly configuration: ConfigurationView;
  /** The project whose loops the list has. */
  readonly project: Project;
  readonly pause: PauseLoop | null;
};

/**
 * The List view of a project's Loops page: the loops named `<project>/<loop>`, and the loops from
 * `loops/<loop>.md` files, which have no project. `pause` is `null` if operator actions are
 * unavailable.
 */
export const LoopsList = ({ configuration, project, pause }: LoopsListProps) => {
  const loops = [
    ...projectLoops(configuration, project),
    ...configuration.loops.filter(({ name }) => !name.includes("/")),
  ];
  const inProjects = new Set(
    configuration.projects.flatMap((entry) => projectQuarantined(configuration, entry)),
  );
  const quarantined = [
    ...projectQuarantined(configuration, project),
    ...configuration.quarantinedLoops.filter((loop) => !inProjects.has(loop)),
  ];
  const empty = loops.length === 0 && quarantined.length === 0;
  return (
    <ConfigurationPage
      title={navigationCopy.loops}
      createKind="loop"
      project={project.id}
      empty={empty}
      counts={loopCounts(loops, quarantined.length)}
      actions={<LoopsViewSwitch project={project.id} view="list" />}
    >
      {pause?.isError === true && <ErrorAlert message={pause.error.message} />}
      {empty ? (
        <ListEmpty {...flowCopy.noLoops} />
      ) : (
        <div className="-mx-2">
          <Table>
            <TableHeader>
              <TableRow variant="static">
                <TableHead className="lg:w-56">Loop</TableHead>
                <TableHead>Trigger</TableHead>
                <TableHead className="hidden lg:table-cell">Condition</TableHead>
                <TableHead className="hidden sm:table-cell">Agent</TableHead>
                <TableHead className="hidden md:table-cell">Approval</TableHead>
                <TableHead>State</TableHead>
                <TableHead>
                  <span className="sr-only">Action</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {quarantined.map((loop) => (
                <QuarantinedRow key={loop.file} project={project.id} loop={loop} />
              ))}
              {loops.map((loop) => (
                <LoopRow key={loop.name} loop={loop} pause={pause} project={project.id} />
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </ConfigurationPage>
  );
};
