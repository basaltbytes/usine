import { TextTooltip } from "~/components/text-tooltip";
import { usePageCommands } from "~/components/command-palette/context";
import { DotsThreeIcon } from "@phosphor-icons/react";
import type { RunId } from "@usine/core/run";
import type { RunSummaryView } from "@usine/api/run";
import { type ReactNode, useState } from "react";
import { type EditIntent } from "~/components/runs/intervention/edit-and-retry";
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
  DropdownMenuTrigger,
} from "~/components/ui/dropdown-menu";
import { type RunActionRequest, useRunAction, useRunAgain } from "~/hooks/runs/actions";
import { dayTimeLabel } from "~/lib/strings";
import {
  retryDescription,
  runActionLabel,
  runActionProgress,
  runAgainBlocked,
  runAgainProgress,
} from "~/lib/runs/strings";
import { useHarnessLabel } from "~/lib/configuration/capabilities";

/** Returns the action shown as a button next to the menu, or `null` if none. */
const primaryAction = (run: RunSummaryView): "approve" | "retry" | null =>
  run.can.approve.allowed
    ? "approve"
    : run.can.retry.allowed && run.can.resolveFailure.allowed
      ? "retry"
      : null;

interface MenuEntry {
  readonly label: string;
  readonly description?: string;
  readonly destructive?: boolean;
  readonly select: () => void;
}

type RowActionsProps = {
  readonly run: RunSummaryView;
  readonly onEdit: (intent: EditIntent) => void;
  readonly openRun: (runId: RunId) => void;
  readonly status: (message: ReactNode) => void;
};

/** While an action is pending, shows its progress instead of the actions. */
export const RowActions = ({ run, onEdit, openRun, status }: RowActionsProps) => {
  const harnessLabel = useHarnessLabel();
  const action = useRunAction();
  const again = useRunAgain();
  const [confirmingCancel, setConfirmingCancel] = useState(false);
  const act = (request: RunActionRequest) =>
    action.mutate(
      { runId: run.id, request },
      {
        onSuccess: () => status(null),
        onError: (error) => status(<span className="text-destructive">{error.message}</span>),
      },
    );
  const runAgain = () =>
    again.mutate(
      { runId: run.id, amendment: "unchanged" },
      {
        onSuccess: (result) => {
          if (result._tag === "Claimed") {
            status(null);
            openRun(result.runId);
          } else status(<span className="text-needs-you">{runAgainBlocked}</span>);
        },
        onError: (error) => status(<span className="text-destructive">{error.message}</span>),
      },
    );
  const latest = run.attempts.at(-1);
  const primary = primaryAction(run);
  const question =
    latest?.outcome?._tag === "Failed" && latest.outcome.failure._tag === "QuestionFailure";
  const entries: Array<MenuEntry> = [];
  if (run.can.approve.allowed && primary !== "approve")
    entries.push({ label: runActionLabel.approve, select: () => act({ action: "approve" }) });
  if (run.can.retry.allowed && primary !== "retry")
    entries.push({
      label: runActionLabel.retry,
      description: retryDescription(run.agentBrain, harnessLabel),
      select: () => act({ action: "retry" }),
    });
  if (run.can.editAndRetry.allowed)
    entries.push({ label: "Edit and retry", select: () => onEdit("retry") });
  if (run.can.runAgain.allowed) {
    entries.push({ label: runActionLabel.runAgain, select: runAgain });
    entries.push({ label: "Edit and run again", select: () => onEdit("runAgain") });
  }
  if (run.can.resolveFailure.allowed && latest !== undefined)
    entries.push({
      label: question ? "Mark answered" : "Mark resolved",
      select: () => act({ action: "resolveFailure", attemptId: latest.id }),
    });
  if (run.can.cancel.allowed)
    entries.push({
      label: runActionLabel.cancel,
      destructive: true,
      select: () => setConfirmingCancel(true),
    });
  usePageCommands(
    action.isPending || again.isPending || confirmingCancel
      ? []
      : [
          ...(primary === null
            ? []
            : [{ label: runActionLabel[primary], select: () => act({ action: primary }) }]),
          ...entries,
        ].map(({ label, select }) => ({
          label: `${label} · ${run.loop} · ${run.id.slice(0, 8)}`,
          run: select,
        })),
  );
  if (action.isPending && action.variables !== undefined)
    return (
      <span role="status" className="text-xs text-muted-foreground">
        {runActionProgress[action.variables.request.action]}
      </span>
    );
  if (again.isPending)
    return (
      <span role="status" className="text-xs text-muted-foreground">
        {runAgainProgress}
      </span>
    );
  return (
    <div className="relative z-10 flex items-center justify-end gap-1">
      {primary !== null && (
        <TextTooltip
          text={primary === "retry" ? retryDescription(run.agentBrain, harnessLabel) : undefined}
        >
          <Button variant="outline" size="sm" onClick={() => act({ action: primary })}>
            {runActionLabel[primary]}
          </Button>
        </TextTooltip>
      )}
      {entries.length > 0 && (
        <DropdownMenu>
          <DropdownMenuTrigger
            render={<Button tone="muted" variant="ghost" size="icon-sm" />}
            aria-label={`Actions for the ${run.loop} run opened ${dayTimeLabel(run.openedAt)}`}
          >
            <DotsThreeIcon weight="bold" className="size-4" aria-hidden="true" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-auto min-w-44">
            <DropdownMenuGroup>
              {entries.map(({ label, description, destructive, select }) => (
                <TextTooltip key={label} text={description}>
                  <DropdownMenuItem
                    variant={destructive === true ? "destructive" : "default"}
                    onClick={select}
                  >
                    {label}
                  </DropdownMenuItem>
                </TextTooltip>
              ))}
            </DropdownMenuGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {run.can.cancel.allowed && (
        <AlertDialog open={confirmingCancel} onOpenChange={setConfirmingCancel}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Cancel {run.loop}?</AlertDialogTitle>
              <AlertDialogDescription>
                The run stops, including any attempt in progress.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>{runActionLabel.keepRunning}</AlertDialogCancel>
              <AlertDialogAction
                variant="destructive"
                onClick={() => {
                  setConfirmingCancel(false);
                  act({ action: "cancel" });
                }}
              >
                {runActionLabel.confirmCancel}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
    </div>
  );
};
