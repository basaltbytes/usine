import { useQuery } from "@tanstack/react-query";
import { runHistoryLoading, runHistoryFailed } from "~/features/projects/strings";
import { taskHistoryQuery } from "~/lib/tasks/queries";
import { ArrowSquareOutIcon, DotsThreeIcon } from "@phosphor-icons/react";
import type { RunId } from "@usine/core/run";
import { type BoardLaneView, type BoardTaskView, isTaskItemRun } from "@usine/api/board";
import type { RunSummaryView } from "@usine/api/run";
import { Fragment, type ReactNode, useState } from "react";
import { ItemMark, itemName } from "~/components/item/mark";
import { StateMark } from "~/components/status-badge";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "~/components/ui/alert-dialog";
import { Button } from "~/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLinkItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "~/components/ui/dropdown-menu";
import { elapsedLabel } from "~/lib/strings";
import { openedTitle, retryDescription, runActionLabel, runStateName } from "~/lib/runs/strings";
import type { RunActions } from "~/hooks/runs/actions";
import type { CardRunAgain } from "~/hooks/projects/run-again";
import { TextTooltip } from "~/components/text-tooltip";
import { useHarnessLabel } from "~/lib/configuration/capabilities";

/** The other writable lanes a card can move to; `disabled` while a move is pending. */
export interface CardMoves {
  readonly targets: ReadonlyArray<BoardLaneView>;
  readonly disabled: boolean;
  readonly onMove: (item: BoardTaskView, lane: BoardLaneView) => void;
}

type RunHistoryProps = {
  readonly item: BoardTaskView;
  readonly displayedRun: RunSummaryView | null;
  readonly openRun: (runId: RunId) => void;
};

const RunHistory = ({ item, displayedRun, openRun }: RunHistoryProps) => {
  const [open, setOpen] = useState(false);
  const origin = item.items.find(({ kind }) => kind === "issue") ?? item;
  const history = useQuery({
    ...taskHistoryQuery(item.repository, origin.number),
    enabled: open,
  });
  const runs = history.data?.runs.filter(({ id }) => id !== displayedRun?.id) ?? [];
  return (
    <DropdownMenuSub open={open} onOpenChange={setOpen}>
      <DropdownMenuSubTrigger>Run history</DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="min-w-48">
        {history.isPending && <DropdownMenuItem disabled>{runHistoryLoading}</DropdownMenuItem>}
        {history.isError && (
          <DropdownMenuItem onClick={() => history.refetch()}>{runHistoryFailed}</DropdownMenuItem>
        )}
        {runs.map((run) => (
          <DropdownMenuItem key={run.id} onClick={() => openRun(run.id)}>
            <span className="truncate">{run.loop}</span>
            <span className="ml-auto flex shrink-0 items-center gap-2 pl-4 text-xs text-muted-foreground">
              <span className="flex items-center gap-2">
                <StateMark state={run.state._tag} />
                {runStateName(run.state)}
              </span>
              <TextTooltip text={openedTitle(run.openedAt)}>
                <time dateTime={run.openedAt} className="font-mono tabular-nums">
                  {elapsedLabel(run.openedAt)}
                </time>
              </TextTooltip>
            </span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
};

type CardMenuProps = {
  readonly readOnly: boolean;
  readonly item: BoardTaskView;
  /** The Run shown on the card, or `null` if none. */
  readonly run: RunSummaryView | null;
  readonly moves: CardMoves;
  readonly openRun: (runId: RunId) => void;
  readonly action: RunActions;
  /** Run again for the card's Task; opens the new Run's drawer on success. */
  readonly again: CardRunAgain;
  readonly className?: string;
};

/**
 * Renders only the actions that currently apply. A Run that opened the Task's issue from another
 * Item can be opened here, and its actions are on the Task of its own Item.
 */
export const CardMenu = ({
  readOnly,
  item,
  run,
  moves,
  openRun,
  action,
  again,
  className,
}: CardMenuProps) => {
  const harnessLabel = useHarnessLabel();
  const [confirmingCancel, setConfirmingCancel] = useState(false);
  const subject = itemName(item);
  const pastCount = item.runCount - (run === null ? 0 : 1);
  const actionable = run !== null && isTaskItemRun(item, run) ? run : null;
  // If the latest Run succeeded or was canceled, there is no Run line, so Run again shows the Loop.
  const ended =
    item.run?.can.runAgain.allowed === true && isTaskItemRun(item, item.run) ? item.run : null;
  const groups: Array<{ readonly key: string; readonly content: ReactNode }> = [
    {
      key: "links",
      content: item.items.map((member) => (
        <DropdownMenuLinkItem
          key={member.itemKey}
          href={member.url}
          target="_blank"
          rel="noreferrer"
          closeOnClick
        >
          Open <ItemMark item={member} linked={false} /> on GitHub
          <ArrowSquareOutIcon className="ml-auto text-muted-foreground" aria-hidden="true" />
        </DropdownMenuLinkItem>
      )),
    },
  ];
  if (run !== null || pastCount > 0)
    groups.push({
      key: "runs",
      content: (
        <>
          {run !== null && (
            <DropdownMenuItem onClick={() => openRun(run.id)}>Open run</DropdownMenuItem>
          )}
          {pastCount > 0 && <RunHistory item={item} displayedRun={run} openRun={openRun} />}
        </>
      ),
    });
  // While an action is pending, the card shows its progress and the menu offers no actions.
  const sending = action.isPending || again.isPending;
  const offered =
    ended !== null ||
    (actionable !== null &&
      (actionable.can.approve.allowed ||
        actionable.can.retry.allowed ||
        actionable.can.cancel.allowed));
  if (!readOnly && !sending && offered)
    groups.push({
      key: "actions",
      content: (
        <>
          {actionable?.can.approve.allowed === true && (
            <DropdownMenuItem
              onClick={() =>
                action.mutate({ runId: actionable.id, request: { action: "approve" } })
              }
            >
              {runActionLabel.approve}
            </DropdownMenuItem>
          )}
          {actionable?.can.retry.allowed === true && (
            <TextTooltip text={retryDescription(actionable.agentBrain, harnessLabel)}>
              <DropdownMenuItem
                onClick={() =>
                  action.mutate({ runId: actionable.id, request: { action: "retry" } })
                }
              >
                {runActionLabel.retry}
              </DropdownMenuItem>
            </TextTooltip>
          )}
          {ended !== null && (
            <DropdownMenuItem onClick={() => again.send(ended)}>
              {runActionLabel.runAgain}
              <span className="ml-auto truncate pl-4 text-xs text-muted-foreground">
                {ended.loop}
              </span>
            </DropdownMenuItem>
          )}
          {actionable?.can.cancel.allowed === true && (
            <DropdownMenuItem variant="destructive" onClick={() => setConfirmingCancel(true)}>
              {runActionLabel.cancel}
            </DropdownMenuItem>
          )}
        </>
      ),
    });
  if (!readOnly && !moves.disabled && moves.targets.length > 0)
    groups.push({
      key: "move",
      content: (
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>Move to</DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="min-w-40">
            {moves.targets.map((lane) => (
              <DropdownMenuItem key={lane.id} onClick={() => moves.onMove(item, lane)}>
                {lane.name}
              </DropdownMenuItem>
            ))}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      ),
    });
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              tone="muted"
              variant="ghost"
              size="icon-sm"
              visibility="contextual"
              className={className}
            />
          }
          aria-label={`Actions for ${subject}`}
        >
          <DotsThreeIcon weight="bold" className="size-4" aria-hidden="true" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-auto min-w-48">
          {groups.map(({ key, content }, index) => (
            <Fragment key={key}>
              {index > 0 && <DropdownMenuSeparator />}
              <DropdownMenuGroup>{content}</DropdownMenuGroup>
            </Fragment>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      {actionable !== null && (
        <AlertDialog open={confirmingCancel} onOpenChange={setConfirmingCancel}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Cancel {actionable.loop}?</AlertDialogTitle>
              <AlertDialogDescription>
                The run on {subject} stops, including any attempt in progress.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>{runActionLabel.keepRunning}</AlertDialogCancel>
              <AlertDialogAction
                variant="destructive"
                onClick={() => {
                  setConfirmingCancel(false);
                  action.mutate({ runId: actionable.id, request: { action: "cancel" } });
                }}
              >
                {runActionLabel.confirmCancel}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
    </>
  );
};
