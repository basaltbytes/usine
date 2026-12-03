import { CiHandoffLine, CiWaitLine } from "~/components/runs/ci";
import { useProjectLinks } from "~/hooks/use-project-links";
import { ArrowsOutSimpleIcon } from "@phosphor-icons/react";
import { useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import type { RunId } from "@usine/core/run";
import type { MachineView, RunDetailView } from "@usine/orchestrator/operator";
import { Option } from "effect";
import { useState } from "react";
import { ErrorAlert } from "~/components/error-alert";
import { ButtonLink } from "~/components/button-link";
import { Tooltip, TooltipContent, TooltipTrigger } from "~/components/ui/tooltip";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "~/components/ui/sheet";
import { useNow } from "~/hooks/use-now";
import { clockLabel, timestampLabel } from "~/lib/strings";
import { machineCreationLine } from "~/lib/workers/strings";
import {
  upgradeWaitLine,
  machineWaitLine,
  messageDeliveryLabel,
  queuedMessageLabel,
} from "~/lib/runs/strings";
import { overviewQuery } from "~/lib/overview";
import { RunHeader } from "~/components/runs/header";
import { ContextualActions } from "~/components/runs/intervention/contextual-actions";
import {
  EditAndRetry,
  type EditIntent,
  editApplies,
} from "~/components/runs/intervention/edit-and-retry";
import { useOpenRun } from "~/hooks/use-open-run";
import { CurrentActivity } from "~/components/runs/transcript/activity";
import { readerDocument, type AttemptEnd } from "~/lib/runs/transcript/document/model";
import { previewText } from "~/lib/runs/transcript/document/text";
import { useHarnessLabel } from "~/lib/configuration/capabilities";
import { projectTranscript } from "~/lib/runs/transcript/model";
import { Outcome } from "~/components/runs/transcript/outcome";
import { RepositoryReferences } from "~/components/references/scope";
import { runDetailQuery } from "~/lib/runs/queries";
import { TextTooltip } from "~/components/text-tooltip";

type LiveSummaryProps = { readonly detail: RunDetailView };

const LiveSummary = ({ detail }: LiveSummaryProps) => {
  const harnessLabel = useHarnessLabel();
  const document = readerDocument(
    projectTranscript(
      detail.transcript,
      detail.run.attempts,
      detail.sessionState,
      new Set(detail.earlierTranscript.map(({ attemptId }) => attemptId)),
      harnessLabel,
    ),
    detail.run.attempts,
    detail.transcript,
  );
  const chapter = [...document.chapters].reverse().find(({ live }) => live);
  const message = document.chapters
    .flatMap(({ rows }) => rows)
    .reverse()
    .find((row) => row._tag === "Message");
  return (
    <div className="space-y-4">
      {chapter === undefined ? (
        <p className="text-muted-foreground">Attempt starting</p>
      ) : (
        <CurrentActivity chapter={chapter} />
      )}
      {message?._tag === "Message" && (
        <section aria-label="Latest message" className="space-y-1">
          <p className="flex items-baseline gap-2 text-xs">
            <span className="font-medium">{message.speaker.name}</span>
            <TextTooltip text={timestampLabel(message.receivedAt)}>
              <time
                dateTime={message.receivedAt}
                className="font-mono tabular-nums text-muted-foreground"
              >
                {clockLabel(message.receivedAt)}
              </time>
            </TextTooltip>
          </p>
          <p className="line-clamp-6 text-md wrap-anywhere">{previewText(message.text)}</p>
          {message.delivery !== null && (
            <p className="text-xs text-muted-foreground">
              {messageDeliveryLabel(message.delivery)}
            </p>
          )}
          {message.queued !== null && (
            <p className="text-xs text-muted-foreground">{queuedMessageLabel(message.queued)}</p>
          )}
        </section>
      )}
    </div>
  );
};

const finalEnd = (run: RunDetailView["run"]): Option.Option<AttemptEnd> => {
  const attempt = run.attempts.at(-1);
  const salvage = attempt?.salvage ?? null;
  const ended = attempt?.outcome;
  // A Run that the operator closed with an outcome keeps its last Attempt's failure.
  const outcome = Option.fromNullishOr(
    ended?._tag === "Succeeded" || ended?._tag === "Failed" ? ended.outcome : null,
  );
  if (run.state === "Succeeded")
    return Option.some({
      _tag: "Succeeded",
      message: Option.fromNullishOr(run.resultMessage),
      outcome,
    });
  if (run.state === "Canceled") return Option.some({ _tag: "Canceled", salvage });
  if (run.state === "Failed" && attempt?.outcome?._tag === "Failed")
    return Option.some({
      _tag: "Failed",
      failure: attempt.outcome.failure,
      report: Option.fromNullishOr(attempt.outcome.report),
      outcome,
      salvage,
    });
  return Option.none();
};

type MachineCreationProps = { readonly machine: MachineView };

const MachineCreation = ({ machine }: MachineCreationProps) => {
  const now = useNow(15_000);
  return <p className="text-muted-foreground">{machineCreationLine(machine, now)}</p>;
};

type RunSummaryProps = { readonly detail: RunDetailView };

export const RunSummary = ({ detail }: RunSummaryProps) => {
  const run = detail.run;
  if (run.upgradeWait !== null)
    return <p className="text-muted-foreground">{upgradeWaitLine(run.upgradeWait)}</p>;
  if (run.machineWait !== null)
    return <p className="text-muted-foreground">{machineWaitLine(run.machineWait)}</p>;
  switch (run.state) {
    case "Pending":
      return <p className="text-muted-foreground">Opened, not scheduled yet</p>;
    case "Waiting":
      return <p className="text-muted-foreground">Waiting for approval</p>;
    case "Queued":
      return detail.machine?.state === "creating" || detail.machine?.state === "preparing" ? (
        <MachineCreation machine={detail.machine} />
      ) : (
        <p className="text-muted-foreground">Approved, waiting for a free worker</p>
      );
    case "AwaitingCi":
      return <CiWaitLine run={run} />;
    case "HandedOff":
      return <CiHandoffLine run={run} />;
    case "Running":
      return <LiveSummary detail={detail} />;
    case "Succeeded":
    case "Failed":
    case "Canceled":
      return Option.match(finalEnd(run), {
        onNone: () => <p className="text-muted-foreground">No attempt started</p>,
        onSome: (end) => (
          <Outcome end={end} outOfMemory={run.attempts.at(-1)?.outOfMemory ?? null} />
        ),
      });
  }
};

type RunDrawerProps = {
  readonly runId: RunId;
  /** If `false`, the last Run stays mounted until the Sheet's exit transition ends. */
  readonly open: boolean;
  readonly close: () => void;
};

export const RunDrawer = ({ runId, open, close }: RunDrawerProps) => {
  const projectLinks = useProjectLinks();
  const { data: overview } = useSuspenseQuery(overviewQuery());
  const queryClient = useQueryClient();
  const detail = useQuery({ ...runDetailQuery(queryClient, runId), enabled: open });
  const [editing, setEditing] = useState<EditIntent | null>(null);
  const openRun = useOpenRun();
  const run = detail.data?.run;
  return (
    <Sheet
      open={open}
      onOpenChange={(next) => {
        if (!next) close();
      }}
    >
      <SheetContent
        variant="continuous"
        side="right"
        aria-label="Run detail"
        className="data-[side=right]:w-full data-[side=right]:sm:max-w-md"
      >
        <SheetHeader variant="detail" className="shrink-0">
          {run === undefined || detail.data === undefined ? (
            <>
              <SheetTitle>Loading…</SheetTitle>
              <SheetDescription>Loading run…</SheetDescription>
            </>
          ) : (
            <>
              <RunHeader
                detail={detail.data}
                overview={overview}
                placement="drawer"
                shared={open}
                as={SheetTitle}
                actions={
                  <ContextualActions detail={detail.data} onEdit={setEditing} openRun={openRun} />
                }
              />
              <SheetDescription className="sr-only">
                Run {run.id} of {run.loop} on {run.repository}
              </SheetDescription>
            </>
          )}
        </SheetHeader>
        <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-5 py-4">
          {detail.isError && <ErrorAlert message={detail.error.message} />}
          {run !== undefined && editing !== null && editApplies(run, editing) && (
            <EditAndRetry
              key={`${run.id}:${editing}`}
              run={run}
              intent={editing}
              close={() => setEditing(null)}
              openRun={openRun}
            />
          )}
          {detail.data !== undefined && (
            <RepositoryReferences repository={detail.data.run.repository}>
              <RunSummary detail={detail.data} />
            </RepositoryReferences>
          )}
          {run !== undefined && (
            <ButtonLink
              {...projectLinks.run(run.repository, run.id)}
              search={{}}
              viewTransition
              variant="outline"
            >
              Open run page
            </ButtonLink>
          )}
        </div>
        {run !== undefined && (
          <Tooltip>
            <TooltipTrigger
              render={
                <ButtonLink
                  {...projectLinks.run(run.repository, run.id)}
                  search={{}}
                  viewTransition
                  aria-label="Open run page"
                  variant="ghost"
                  size="icon-sm"
                  className="absolute top-4 right-11"
                />
              }
            >
              <ArrowsOutSimpleIcon aria-hidden="true" />
            </TooltipTrigger>
            <TooltipContent side="bottom">Open run page</TooltipContent>
          </Tooltip>
        )}
      </SheetContent>
    </Sheet>
  );
};
