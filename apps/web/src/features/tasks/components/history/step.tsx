import { useQuery } from "@tanstack/react-query";
import type { RunId } from "@usine/core/run";
import type { RunSummaryView } from "@usine/api/run";
import type { TaskAttemptChangesView, TaskCommentView, TaskItemView } from "@usine/api/task";
import { type ReactNode, useState } from "react";
import type { ItemRef as SourceItemRef } from "@usine/core/item";
import { ItemMark, type ItemRef } from "~/components/item/mark";
import { SourceItem } from "~/components/item/source";
import { Markdown } from "~/components/markdown";
import { ApprovalLine } from "~/components/runs/approval";
import { editApplies, type EditIntent } from "~/components/runs/intervention/edit-and-retry";
import { RunAgainLine } from "~/components/runs/run-again";
import { RunVerdictMark } from "~/components/runs/verdict";
import { RunWho } from "~/components/runs/who";
import { Button } from "~/components/ui/button";
import { Skeleton } from "~/components/ui/skeleton";
import { RunEdit } from "~/features/tasks/components/history/edit";
import { RunEffects } from "~/features/tasks/components/history/effects";
import { RowActions } from "~/features/tasks/components/runs/actions";
import { Duration } from "~/features/tasks/components/runs/duration";
import { FailureLine } from "~/features/tasks/components/runs/failure-line";
import { Opened } from "~/features/tasks/components/runs/opened";
import { hideDetails, openRunLabel, showDetails } from "~/features/tasks/strings";
import { runTextQuery } from "~/lib/runs/queries";
import { resultParts, runVerdict } from "~/lib/runs/result";
import { ciPassedLine } from "~/lib/runs/strings";
import { loopShortName } from "~/lib/strings";

type StepProps = {
  readonly run: RunSummaryView;
  /** The Run's Item, if the Task has more than one. */
  readonly item: TaskItemView | null;
  /** The Item outside the Task that the Run worked on when it opened the Task's issue. */
  readonly source: SourceItemRef | null;
  readonly pushes: ReadonlyArray<TaskAttemptChangesView>;
  readonly comments: ReadonlyArray<TaskCommentView>;
  /** The pull request the Run opened, if it isn't the Run's own Item. */
  readonly opened: ItemRef | null;
  readonly openRun: (runId: RunId) => void;
};

/**
 * One Run of the Task's history: its loop, verdict, agent and times, then the first paragraph of
 * its result, what it did on GitHub, and the rest of the result behind Details.
 */
export const Step = ({ run, item, source, pushes, comments, opened, openRun }: StepProps) => {
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<EditIntent | null>(null);
  const [status, setStatus] = useState<ReactNode>(null);
  const result = useQuery({
    ...runTextQuery(run.id, "result"),
    enabled: run.state._tag === "Succeeded",
    select: resultParts,
  });
  const verdict = runVerdict(run, result.data?.outcome ?? null);
  return (
    <li className="relative pb-6 pl-6 last:pb-0">
      {/* A 12px box centred on the rail and on the row's 28px line; it hides the rail behind it. */}
      <RunVerdictMark verdict={verdict} className="absolute top-2 left-[-6.5px] bg-background" />
      <div className="flex min-h-7 flex-wrap items-center gap-x-3 gap-y-1 text-sm leading-5">
        <button
          type="button"
          aria-label={openRunLabel(loopShortName(run.loop))}
          onClick={() => openRun(run.id)}
          className="cursor-pointer rounded-sm font-medium text-foreground underline decoration-border underline-offset-4 outline-none hover:decoration-foreground focus-visible:outline-2 focus-visible:outline-ring/70 focus-visible:outline-solid"
        >
          {loopShortName(run.loop)}
        </button>
        {item !== null && <ItemMark item={item} />}
        {source !== null && (
          <span className="min-w-0 truncate text-xs text-muted-foreground">
            <SourceItem item={source} />
          </span>
        )}
        {!verdict.quiet && (
          <span className="text-xs font-medium whitespace-nowrap">{verdict.text}</span>
        )}
        <span className="flex items-center text-xs text-muted-foreground">
          <RunWho agent={run.agent} brain={run.attempts.at(-1)?.brain ?? run.agentBrain} />
        </span>
        <span className="ml-auto flex items-center gap-x-3 text-muted-foreground">
          <Opened run={run} />
          <Duration run={run} />
          <RowActions run={run} onEdit={setEditing} openRun={openRun} status={setStatus} />
        </span>
      </div>
      <div className="mt-1.5 max-w-[100ch] space-y-2">
        <FailureLine run={run} />
        {run.runAgain !== null && <RunAgainLine run={run} source="link" className="text-xs" />}
        {run.approval !== null && <ApprovalLine approval={run.approval} className="text-xs" />}
        {status !== null && (
          <p role="status" className="text-xs">
            {status}
          </p>
        )}
        {run.state._tag === "Succeeded" &&
          (result.isPending ? (
            <Skeleton className="h-5 w-3/4" />
          ) : (
            result.data !== undefined &&
            (result.data.headline !== "" ? (
              <Markdown className="text-sm wrap-anywhere">{result.data.headline}</Markdown>
            ) : (
              result.data.ciWait !== null && (
                <p className="text-sm">
                  {ciPassedLine(result.data.ciWait.head, result.data.ciWait.pullRequest)}
                </p>
              )
            ))
          ))}
        <RunEffects
          repository={run.repository}
          pushes={pushes}
          comments={comments}
          opened={opened}
        />
        {result.data !== undefined && result.data.rest !== "" && (
          <>
            {open && <Markdown className="pt-1 text-sm wrap-anywhere">{result.data.rest}</Markdown>}
            <Button
              variant="disclosure"
              size="detail"
              aria-expanded={open}
              onClick={() => setOpen(!open)}
              className="-ml-2"
            >
              {open ? hideDetails : showDetails}
            </Button>
          </>
        )}
        {editing !== null && editApplies(run, editing) && (
          <RunEdit
            key={`${run.id}:${editing}`}
            runId={run.id}
            intent={editing}
            close={() => setEditing(null)}
            openRun={openRun}
          />
        )}
      </div>
    </li>
  );
};
