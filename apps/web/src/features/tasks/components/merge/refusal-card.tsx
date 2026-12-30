import type { ProjectId } from "@usine/core/project";
import type { RunId } from "@usine/core/run";
import type { TaskPageView } from "@usine/api/task";
import { RunChip } from "~/components/references/chips";
import { RunIdLink } from "~/components/runs/run-id-link";
import { Button } from "~/components/ui/button";
import { PopoverContent, PopoverDescription } from "~/components/ui/popover";
import { Spinner } from "~/components/ui/spinner";
import { mergeCheckAgain } from "~/features/tasks/strings";

/** Why a pull request can't merge now. */
export type MergeRefusal = {
  /** One sentence or fragment, as plain text. */
  readonly reason: string;
  /** The error of a check that failed. */
  readonly detail?: string;
  /** The run that `reason` names. */
  readonly run?: RunId;
};

/** The check that answers whether the pull request can merge. */
export type MergeRecheck = {
  readonly checking: boolean;
  readonly start: () => void;
};

type RefusalCardProps = {
  /** The accessible name of the card. */
  readonly label: string;
  readonly project: ProjectId;
  readonly task: TaskPageView;
  readonly refusal: MergeRefusal;
  readonly recheck: MergeRecheck;
};

/**
 * The card of a Merge button that is off: the reason, the run that it names, and the action that
 * checks again. Focus stays on the button when the card opens, and Tab goes into the card.
 */
export const RefusalCard = ({ label, project, task, refusal, recheck }: RefusalCardProps) => {
  const run = task.runs.find(({ id }) => id === refusal.run);
  return (
    <PopoverContent variant="detail" align="end" initialFocus={false} aria-label={label}>
      <div role="status" className="flex flex-col gap-1 leading-5 wrap-anywhere">
        <p>{refusal.reason}</p>
        {refusal.detail !== undefined && <PopoverDescription>{refusal.detail}</PopoverDescription>}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        {run !== undefined ? (
          <RunChip project={project} run={run} />
        ) : (
          refusal.run !== undefined && <RunIdLink repository={task.repository} run={refusal.run} />
        )}
        <Button
          variant="outline"
          size="sm"
          disabled={recheck.checking}
          focusableWhenDisabled
          onClick={recheck.start}
        >
          {recheck.checking && <Spinner aria-hidden="true" data-icon="inline-start" />}
          {mergeCheckAgain}
        </Button>
      </div>
    </PopoverContent>
  );
};
