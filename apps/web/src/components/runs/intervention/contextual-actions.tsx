import { usePageCommands } from "~/components/command-palette/context";
import { DotsThreeIcon } from "@phosphor-icons/react";
import type { RunId } from "@usine/core/run";
import type { RunDetailView } from "@usine/api/run";
import { Match } from "effect";
import { useId, useState } from "react";
import { ErrorAlert } from "~/components/error-alert";
import { Button } from "~/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "~/components/ui/dropdown-menu";
import { cn } from "~/lib/utils";
import { accessRefusal } from "~/lib/can";
import { retryDescription, runActionLabel, runAgainBlocked } from "~/lib/runs/strings";
import {
  type RunActionRequest,
  unchangedRunAgain,
  useRunAction,
  useRunAgain,
} from "~/hooks/runs/actions";
import { actionLabel, actionPlan, type RunAction } from "~/lib/runs/intervention/action-plan";
import type { EditIntent } from "~/components/runs/intervention/edit-and-retry";
import { useHarnessLabel } from "~/lib/configuration/capabilities";

type ContextualActionsProps = {
  readonly detail: Pick<RunDetailView, "run" | "agentDefinitionChanged">;
  /** Opens the task and Agent editor for a retry or a run again. */
  readonly onEdit: (intent: EditIntent) => void;
  /** Opens the Run that Run again created. */
  readonly openRun: (runId: RunId) => void;
  readonly className?: string;
};

/** Renders the Run's primary and secondary actions as buttons and the rest in a menu. If no action applies, renders nothing. */
export const ContextualActions = ({
  detail,
  onEdit,
  openRun,
  className,
}: ContextualActionsProps) => {
  const { run, agentDefinitionChanged } = detail;
  const retryDescriptionId = useId();
  const harnessLabel = useHarnessLabel();
  const mutation = useRunAction();
  const again = useRunAgain();
  const [confirmCancel, setConfirmCancel] = useState(false);
  const busy = mutation.isPending || again.isPending;
  const act = (request: RunActionRequest) =>
    mutation.mutate({ runId: run.id, request }, { onSuccess: () => setConfirmCancel(false) });
  const select = (action: RunAction) =>
    Match.valueTags(action, {
      Approve: () => act({ action: "approve" }),
      Retry: () => act({ action: "retry" }),
      RetryCurrentAgent: () => act({ action: "retryWithCurrentAgent" }),
      EditRetry: () => onEdit("retry"),
      RunAgain: () =>
        again.mutate(unchangedRunAgain(run), {
          onSuccess: (result) => {
            if (result._tag === "Claimed") openRun(result.runId);
          },
        }),
      EditRunAgain: () => onEdit("runAgain"),
      Resolve: ({ attemptId }) => act({ action: "resolveFailure", attemptId }),
      Cancel: () => setConfirmCancel(true),
    });
  const { primary, secondary, more } = actionPlan(detail);
  usePageCommands(
    busy || confirmCancel
      ? []
      : [primary, secondary, ...more].flatMap((action) =>
          action === null
            ? []
            : [{ label: `${actionLabel(action)} · ${run.id}`, run: () => select(action) }],
        ),
  );
  if (primary === null && secondary === null && more.length === 0) {
    // A member who may not act on this run reads why instead of the buttons.
    const refusal = accessRefusal(Object.values(run.can));
    return refusal === undefined ? null : (
      <p className={cn("text-xs text-muted-foreground", className)}>{refusal}</p>
    );
  }
  return (
    <div className={cn("max-w-sm space-y-2", className)}>
      <div role="group" aria-label="Run actions" className="flex flex-wrap items-center gap-2">
        {confirmCancel ? (
          <>
            <Button variant="destructive" disabled={busy} onClick={() => act({ action: "cancel" })}>
              {runActionLabel.confirmCancel}
            </Button>
            <Button variant="ghost" disabled={busy} onClick={() => setConfirmCancel(false)}>
              {runActionLabel.keepRunning}
            </Button>
          </>
        ) : (
          <>
            {primary !== null && (
              <Button
                disabled={busy}
                aria-describedby={primary._tag === "Retry" ? retryDescriptionId : undefined}
                onClick={() => select(primary)}
              >
                {actionLabel(primary)}
              </Button>
            )}
            {secondary !== null && (
              <Button
                variant={secondary._tag === "Cancel" ? "ghost" : "outline"}
                disabled={busy}
                aria-describedby={secondary._tag === "Retry" ? retryDescriptionId : undefined}
                onClick={() => select(secondary)}
              >
                {actionLabel(secondary)}
              </Button>
            )}
            {more.length > 0 && (
              <DropdownMenu>
                <DropdownMenuTrigger
                  disabled={busy}
                  render={<Button tone="muted" variant="ghost" size="icon" />}
                  aria-label="More actions"
                >
                  <DotsThreeIcon weight="bold" className="size-4" aria-hidden="true" />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-auto min-w-44">
                  <DropdownMenuGroup>
                    {more.map((action) => (
                      <DropdownMenuItem
                        key={action._tag}
                        aria-describedby={action._tag === "Retry" ? retryDescriptionId : undefined}
                        variant={action._tag === "Cancel" ? "destructive" : "default"}
                        onClick={() => select(action)}
                      >
                        {actionLabel(action)}
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuGroup>
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </>
        )}
      </div>
      {run.can.retry.allowed && (
        <div className="space-y-1 text-xs wrap-anywhere text-muted-foreground">
          <p id={retryDescriptionId}>{retryDescription(run.agentBrain, harnessLabel)}</p>
          {agentDefinitionChanged && (
            <p>
              The loaded definition of {run.agent} has changed. Retry with current agent and edit
              and retry use the current definition.
            </p>
          )}
        </div>
      )}
      {again.data?._tag === "CycleBlocked" && (
        <p role="status" className="text-xs text-needs-you">
          {runAgainBlocked}
        </p>
      )}
      {mutation.isError && <ErrorAlert message={mutation.error.message} />}
      {again.isError && <ErrorAlert message={again.error.message} />}
    </div>
  );
};
