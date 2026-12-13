import { TextTooltip } from "~/components/text-tooltip";
import { Button } from "~/components/ui/button";
import { type RunFailure } from "~/lib/projects/failure";
import { type RunActions } from "~/hooks/runs/actions";
import { retryDescription, runActionLabel } from "~/lib/runs/strings";
import { useHarnessLabel } from "~/lib/configuration/capabilities";

type RetryButtonProps = {
  readonly failure: RunFailure;
  readonly action: RunActions | null;
};

export const RetryButton = ({ failure, action }: RetryButtonProps) => {
  const harnessLabel = useHarnessLabel();
  return action !== null && failure.run.can.retry.allowed && !action.isPending ? (
    <TextTooltip text={retryDescription(failure.run.agentBrain, harnessLabel)}>
      <Button
        variant="outline"
        size="xs"
        className="relative z-10"
        onClick={() => action.mutate({ runId: failure.run.id, request: { action: "retry" } })}
      >
        {runActionLabel.retry}
      </Button>
    </TextTooltip>
  ) : null;
};
