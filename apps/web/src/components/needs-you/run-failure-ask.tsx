import type { RunFailureNeed } from "@usine/orchestrator/operator";
import type { ReactNode } from "react";
import { NeedItem } from "~/components/needs-you/need-item";
import { Button } from "~/components/ui/button";
import { DropdownMenuItem } from "~/components/ui/dropdown-menu";
import { isRunOperationRejected, usePendingRunAction, useRunAction } from "~/hooks/runs/actions";
import { useOpenRun } from "~/hooks/use-open-run";
import { useCanOperateRepository } from "~/lib/permissions";
import {
  applyCiLabelsDescription,
  needCopy,
  needOpenFixRunLabel,
  pickOutcomeDescription,
  pickOutcomeLabel,
  runFailureDescription,
} from "~/lib/needs-you/strings";
import { runActionLabel, runActionProgress } from "~/lib/runs/strings";
import { useHarnessLabel } from "~/lib/configuration/capabilities";

type RunFailureAskProps = {
  readonly need: RunFailureNeed;
  readonly dismiss: ReactNode;
};

/**
 * Renders a failed Run; once a CI fix Run takes its work, names that Run, its progress, and opens
 * it. Names the loop's label change that GitHub refused, if any. A Run whose CI wait ended because
 * CI didn't finish offers to apply its CI labels; the server refuses while CI on the same head
 * hasn't passed, and the entry shows why. A Run whose report named no outcome that usine could
 * apply offers the loop's outcomes to pick.
 */
export const RunFailureAsk = ({ need, dismiss }: RunFailureAskProps) => {
  const harnessLabel = useHarnessLabel();
  const openRun = useOpenRun();
  const permitted = useCanOperateRepository(need.repository);
  const action = useRunAction();
  const sent = usePendingRunAction(need.runId);
  const fixRun = need.fixRun;
  const attemptId = need.unfinishedCiAttemptId;
  const pick = need.outcomePick;
  const outcomeActions =
    permitted && pick !== undefined ? (
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm text-muted-foreground">{pickOutcomeLabel}</span>
        {pick.outcomes.map((outcome) => (
          <Button
            key={outcome}
            variant="outline"
            title={pickOutcomeDescription(outcome)}
            disabled={sent !== undefined}
            onClick={() =>
              action.mutate({
                runId: need.runId,
                request: { action: "pickOutcome", attemptId: pick.attemptId, outcome },
              })
            }
          >
            {outcome}
          </Button>
        ))}
      </div>
    ) : undefined;
  return (
    <NeedItem
      copy={needCopy(need, harnessLabel)}
      loop={need.loop}
      dismiss={dismiss}
      open={() => openRun(need.runId)}
      description={runFailureDescription(need)}
      error={
        action.error === null || isRunOperationRejected(action.error) ? null : action.error.message
      }
      actions={
        outcomeActions ??
        (permitted && attemptId !== undefined ? (
          <Button
            variant="outline"
            title={applyCiLabelsDescription}
            disabled={sent !== undefined}
            onClick={() =>
              action.mutate({
                runId: need.runId,
                request: { action: "applyCiLabels", attemptId },
              })
            }
          >
            {sent === "applyCiLabels"
              ? runActionProgress.applyCiLabels
              : runActionLabel.applyCiLabels}
          </Button>
        ) : undefined)
      }
      menu={
        fixRun !== null && (
          <DropdownMenuItem onClick={() => openRun(fixRun.runId)}>
            {needOpenFixRunLabel}
          </DropdownMenuItem>
        )
      }
    />
  );
};
