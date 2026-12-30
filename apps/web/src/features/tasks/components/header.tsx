import { usePageCommands } from "~/components/command-palette/context";
import { moveToLaneLabel } from "~/lib/projects/strings";
import { CaretDownIcon, KanbanIcon } from "@phosphor-icons/react";
import type { ProjectView } from "@usine/api/overview";
import type { TaskPageView } from "@usine/api/task";
import { Option } from "effect";
import { ErrorAlert } from "~/components/error-alert";
import { ItemHeading } from "~/components/item/heading";
import { taskIdentity } from "~/components/item/identity";
import { itemName } from "~/components/item/mark";
import { PullRequestMarks } from "~/components/item/pull-request-marks";
import { LabelBadge } from "~/components/label-badge";
import { PageFact, PageHeader } from "~/components/page";
import { NeedsYouBadge } from "~/components/status-badge";
import { Button } from "~/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "~/components/ui/dropdown-menu";
import { cardLabels, type LabelCatalog } from "~/lib/projects/card";
import { useBoardMoves } from "~/hooks/projects/moves";
import { projectId } from "~/lib/overview";
import { moveProgressMessage } from "~/lib/projects/strings";
import { MergeButton } from "~/features/tasks/components/merge/merge";
import { useMergePullRequest } from "~/features/tasks/hooks/merge";
import { mergeFailed } from "~/features/tasks/strings";

type TaskHeaderProps = {
  readonly task: TaskPageView;
  readonly project: ProjectView;
  /** Whether operator actions are unavailable, as in setup mode. */
  readonly disabled: boolean;
};

/**
 * Shows Move to only if the card's `can.move` allows it, another writable lane exists, and no move
 * of this Task is pending, and Merge for each open pull request to a member who can maintain the
 * project.
 */
export const TaskHeader = ({ task, project, disabled }: TaskHeaderProps) => {
  const moves = useBoardMoves(project);
  const merge = useMergePullRequest(task);
  const open = disabled
    ? []
    : task.items.filter(({ kind, state }) => kind === "pr" && state === "pr-open");
  const [first] = task.items;
  const current = task.items.find(({ itemKey }) => itemKey === task.current) ?? first;
  const placed = project.board.lanes
    .flatMap((lane) => lane.items.map((card) => ({ lane, card })))
    .find(({ card }) => card.itemKey === task.current);
  const pending =
    placed === undefined
      ? undefined
      : moves.moves.find(({ itemKey }) => itemKey === placed.card.itemKey);
  const targets =
    placed === undefined
      ? []
      : project.board.lanes.filter(
          (lane) => lane._tag === "WritableBoardLane" && lane.id !== placed.lane.id,
        );
  // The project read confirms the lane after GitHub synchronizes the move.
  const laneName =
    project.board.lanes.find(({ id }) => id === pending?.toLane)?.name ??
    placed?.lane.name ??
    task.lane.name;
  const laneLabels = new Set<string>(
    project.board.lanes.flatMap((lane) => (lane._tag === "WritableBoardLane" ? lane.labels : [])),
  );
  const labels =
    placed === undefined
      ? current.labels
      : cardLabels(placed.card, placed.lane).filter(
          (label) => pending === undefined || !laneLabels.has(label),
        );
  const catalog: LabelCatalog = new Map(project.labels.map((label) => [label.name, label]));
  const movable =
    !disabled &&
    placed?.card.can.move.allowed === true &&
    !moves.isPending &&
    pending === undefined &&
    targets.length > 0;
  usePageCommands(
    placed !== undefined && movable
      ? targets.map((lane) => ({
          label: moveToLaneLabel(lane.name),
          run: () => moves.moveItem(placed.card, lane),
        }))
      : [],
  );
  const { origin, pullRequests } = taskIdentity(task.items);
  return (
    <div className="flex flex-col gap-3">
      <PageHeader
        actionsBeside="sm"
        heading={<ItemHeading variant="page" item={Option.some(origin)} title={task.title} />}
        facts={
          <>
            <PullRequestMarks pullRequests={pullRequests} />
            <PageFact icon={KanbanIcon} title="Lane">
              <span className="text-foreground">{laneName}</span>
            </PageFact>
            {pending !== undefined && (
              <span role="status">{moveProgressMessage(pending.phase)}</span>
            )}
            {labels.length > 0 && (
              <span className="flex flex-wrap gap-1">
                {labels.map((label) => (
                  <LabelBadge key={label} name={label} label={catalog.get(label)} />
                ))}
              </span>
            )}
            {task.needsYou && <NeedsYouBadge />}
          </>
        }
        {...(open.length > 0 || (placed !== undefined && movable)
          ? {
              actions: (
                <div className="flex flex-wrap items-center justify-end gap-x-4 gap-y-2">
                  {open.map((item) => (
                    <MergeButton
                      key={item.itemKey}
                      project={projectId(project)}
                      task={task}
                      item={item}
                      several={open.length > 1}
                      merge={merge}
                    />
                  ))}
                  {placed !== undefined && movable && (
                    <DropdownMenu>
                      <DropdownMenuTrigger
                        render={<Button variant="outline" />}
                        aria-label={`Move ${itemName(current)} to another lane`}
                      >
                        Move to
                        <CaretDownIcon data-icon="inline-end" aria-hidden="true" />
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end" className="w-auto min-w-40">
                        <DropdownMenuGroup>
                          {targets.map((lane) => (
                            <DropdownMenuItem
                              key={lane.id}
                              onClick={() => moves.moveItem(placed.card, lane)}
                            >
                              {lane.name}
                            </DropdownMenuItem>
                          ))}
                        </DropdownMenuGroup>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  )}
                </div>
              ),
            }
          : {})}
      />
      {moves.error !== null && <ErrorAlert className="max-w-3xl" message={moves.error.message} />}
      {merge.error !== null && (
        <ErrorAlert className="max-w-3xl" title={mergeFailed} message={merge.error.message} />
      )}
    </div>
  );
};
