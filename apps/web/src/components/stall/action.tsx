import { useCanOperateLoop, useCanOperateRepository } from "~/lib/permissions";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { LoopName } from "@usine/core/loop";
import type { CycleBudgetUsedUpView, StalledItemView } from "@usine/api/desk";
import type { RunSummaryView } from "@usine/api/run";
import { overviewQuery } from "~/lib/overview";
import { deskQuery } from "~/lib/desk/queries";
import { Button } from "~/components/ui/button";
import { cn } from "~/lib/utils";
import { api } from "~/lib/api";
import {
  retryDescription,
  runActionLabel,
  runActionProgress,
  runAgainBlocked,
} from "~/lib/runs/strings";
import { type RunActionRequest, useRunAction, useRunAgain } from "~/hooks/runs/actions";
import { useHarnessLabel } from "~/lib/configuration/capabilities";

/** The placement: at the end of a desk row, or under the reason on a Board card. */
type StallActionAppearance = "row" | "card";

const useRefreshDesk = () => {
  const queryClient = useQueryClient();
  return () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: overviewQuery().queryKey }),
      queryClient.invalidateQueries({ queryKey: deskQuery().queryKey }),
    ]);
};

type ActionButtonProps = {
  readonly appearance: StallActionAppearance;
  readonly label: string;
  readonly description?: string;
  readonly disabled: boolean;
  readonly error: string | null;
  readonly onClick: () => void;
};

const ActionButton = ({
  appearance,
  label,
  description,
  disabled,
  error,
  onClick,
}: ActionButtonProps) => (
  <span
    className={cn(
      "inline-flex flex-col gap-1",
      appearance === "row" ? "items-end" : "relative z-10 items-start",
    )}
  >
    <Button
      tone={appearance === "row" ? "muted" : undefined}
      variant={appearance === "row" ? "ghost" : "outline"}
      size={appearance === "row" ? "default" : "xs"}
      title={description}
      disabled={disabled}
      onClick={(event) => {
        event.stopPropagation();
        onClick();
      }}
    >
      {label}
    </Button>
    {error !== null && (
      <span
        role="alert"
        className={cn(
          "text-xs whitespace-normal text-destructive",
          appearance === "row" && "max-w-56 text-right",
        )}
      >
        {error}
      </span>
    )}
  </span>
);

type RunActionProps = {
  readonly appearance: StallActionAppearance;
  readonly run: RunSummaryView;
  readonly request: RunActionRequest;
  readonly label: string;
};

/**
 * Renders Approve, Retry, Retry with current agent, Mark resolved, or Mark answered for the Run that
 * blocks the Item.
 */
const RunAction = ({ appearance, run, request, label }: RunActionProps) => {
  const harnessLabel = useHarnessLabel();
  const action = useRunAction();
  return (
    <ActionButton
      appearance={appearance}
      label={action.isPending ? runActionProgress[request.action] : label}
      {...(request.action === "retry"
        ? { description: retryDescription(run.agentBrain, harnessLabel) }
        : {})}
      disabled={action.isPending}
      error={action.error?.message ?? null}
      onClick={() => action.mutate({ runId: run.id, request })}
    />
  );
};

type RunAgainActionProps = {
  readonly appearance: StallActionAppearance;
  readonly run: RunSummaryView;
};

const RunAgainAction = ({ appearance, run }: RunAgainActionProps) => {
  const again = useRunAgain();
  const blocked = again.data?._tag === "CycleBlocked";
  return (
    <ActionButton
      appearance={appearance}
      label={again.isPending ? "Opening…" : runActionLabel.runAgain}
      disabled={again.isPending}
      error={blocked ? runAgainBlocked : (again.error?.message ?? null)}
      onClick={() => again.mutate({ runId: run.id, amendment: "unchanged" })}
    />
  );
};

type ResetBudgetActionProps = {
  readonly appearance: StallActionAppearance;
  readonly reason: CycleBudgetUsedUpView;
};

const ResetBudgetAction = ({ appearance, reason }: ResetBudgetActionProps) => {
  const refresh = useRefreshDesk();
  const reset = useMutation({
    mutationFn: () =>
      api((client) => client.resetCycleBudget({ payload: { askId: reason.ask.id } })),
    onSuccess: refresh,
  });
  return (
    <ActionButton
      appearance={appearance}
      label={reset.isPending ? "Resetting…" : "Reset cycle budget"}
      disabled={reset.isPending}
      error={reset.error?.message ?? null}
      onClick={() => reset.mutate()}
    />
  );
};

type ResumeActionProps = {
  readonly appearance: StallActionAppearance;
  readonly loop: LoopName;
};

const ResumeAction = ({ appearance, loop }: ResumeActionProps) => {
  const refresh = useRefreshDesk();
  const resume = useMutation({
    mutationFn: () => api((client) => client.unpause({ params: { loop } })),
    onSuccess: refresh,
  });
  return (
    <ActionButton
      appearance={appearance}
      label={resume.isPending ? "Resuming…" : "Resume"}
      disabled={resume.isPending}
      error={resume.error?.message ?? null}
      onClick={() => resume.mutate()}
    />
  );
};

type StallActionProps = {
  readonly stalled: StalledItemView;
  readonly readOnly: boolean;
  readonly appearance: StallActionAppearance;
};

/** Renders the action that unblocks a stalled Item, or nothing if there is none or `readOnly` is set. */
export const StallAction = ({ stalled, readOnly, appearance }: StallActionProps) => {
  const operateLoop = useCanOperateLoop(stalled.loop);
  const operateRepository = useCanOperateRepository(stalled.repository);
  const permitted = stalled.reason._tag === "LoopPaused" ? operateLoop : operateRepository;
  if (readOnly || !permitted) return null;
  const reason = stalled.reason;
  switch (reason._tag) {
    case "AwaitingApproval":
      return reason.run.can.approve.allowed ? (
        <RunAction
          appearance={appearance}
          run={reason.run}
          request={{ action: "approve" }}
          label={runActionLabel.approve}
        />
      ) : null;
    case "SuppressedForOperator": {
      const attempt = reason.run.attempts.at(-1);
      if (!reason.run.can.resolveFailure.allowed || attempt === undefined) return null;
      const question =
        attempt.outcome?._tag === "Failed" && attempt.outcome.failure._tag === "QuestionFailure";
      return (
        <RunAction
          appearance={appearance}
          run={reason.run}
          request={{ action: "resolveFailure", attemptId: attempt.id }}
          label={question ? "Mark answered" : "Mark resolved"}
        />
      );
    }
    case "ConfigurationHeld":
      // The Agent is unchanged, so only a harness update on the worker makes Retry succeed.
      return reason.run.can.retry.allowed ? (
        <RunAction
          appearance={appearance}
          run={reason.run}
          request={{ action: "retry" }}
          label={runActionLabel.retry}
        />
      ) : null;
    case "CycleBudgetUsedUp":
      return <ResetBudgetAction appearance={appearance} reason={reason} />;
    case "RunFailed":
      if (reason.agentChangedSinceConfigurationFailure)
        return reason.run.can.retryWithCurrentAgent.allowed ? (
          <RunAction
            appearance={appearance}
            run={reason.run}
            request={{ action: "retryWithCurrentAgent" }}
            label={runActionLabel.retryWithCurrentAgent}
          />
        ) : null;
      return reason.run.can.retry.allowed ? (
        <RunAction
          appearance={appearance}
          run={reason.run}
          request={{ action: "retry" }}
          label={runActionLabel.retry}
        />
      ) : null;
    case "ClosedUnchanged":
      return reason.run.can.runAgain.allowed ? (
        <RunAgainAction appearance={appearance} run={reason.run} />
      ) : null;
    case "LoopPaused":
      return <ResumeAction appearance={appearance} loop={stalled.loop} />;
    case "WaitingForStop":
    case "WaitingForUpgrade":
    case "QueuedForWorker":
    case "AwaitingPoll":
      return null;
  }
};
