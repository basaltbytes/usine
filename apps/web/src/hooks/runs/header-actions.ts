import type { RunDetailView } from "@usine/api/run";
import type { RunId } from "@usine/core/run";
import { Match } from "effect";
import type { EditIntent } from "~/components/runs/intervention/edit-and-retry";
import {
  type RunActionRequest,
  unchangedRunAgain,
  usePendingRunAction,
  useRunAction,
  useRunAgain,
} from "~/hooks/runs/actions";
import { accessRefusal } from "~/lib/can";
import { actionPlan, type RunAction } from "~/lib/runs/intervention/action-plan";
import { runActionProgress, runAgainProgress } from "~/lib/runs/strings";

type HeaderActionsOptions = {
  readonly detail: Pick<RunDetailView, "run" | "agentDefinitionChanged">;
  /** Opens the task and Agent editor for a retry or a run again. */
  readonly onEdit: (intent: EditIntent) => void;
  /** Opens the Run that Run again created. */
  readonly openRun: (runId: RunId) => void;
};

/** Returns the actions that a Run's header offers, how to send them, and what came of the last one. */
export const useHeaderActions = ({ detail, onEdit, openRun }: HeaderActionsOptions) => {
  const { run } = detail;
  const mutation = useRunAction();
  const again = useRunAgain();
  const pending = usePendingRunAction(run.id);
  const act = (request: RunActionRequest) => mutation.mutate({ runId: run.id, request });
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
    });
  const plan = actionPlan(detail);
  const offersNothing =
    plan.primary === null && plan.secondary === null && plan.more.length === 0 && !plan.cancelable;
  return {
    plan,
    select,
    cancel: () => act({ action: "cancel" }),
    busy: again.isPending || pending !== undefined,
    /** What the action in flight does, in place of the state's word, or null for none. */
    progress: again.isPending
      ? runAgainProgress
      : pending === undefined || pending === "operation"
        ? null
        : runActionProgress[pending],
    /** Why the member may not act on the Run, or undefined if they may or no action applies. */
    refusal: offersNothing ? accessRefusal(Object.values(run.can)) : undefined,
    /** Whether the item's cycle budget blocked the last Run again. */
    cycleBlocked: again.data?._tag === "CycleBlocked",
    errors: [mutation.error, again.error].flatMap((error) =>
      error === null ? [] : [error.message],
    ),
  };
};

export type HeaderActions = ReturnType<typeof useHeaderActions>;
