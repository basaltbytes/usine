import { ArrowsOutSimpleIcon } from "@phosphor-icons/react";
import { useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { RunId } from "@usine/core/run";
import type { NavigationView } from "@usine/api/overview";
import type { RunDetailView } from "@usine/api/run";
import { Option } from "effect";
import { useRef, useState } from "react";
import { ButtonLink } from "~/components/button-link";
import { ErrorAlert } from "~/components/error-alert";
import { ItemHeading } from "~/components/item/heading";
import { taskCard } from "~/components/item/identity";
import { Markdown } from "~/components/markdown";
import { RepositoryReferences } from "~/components/references/scope";
import { EventDocument } from "~/components/runs/documents";
import { Steer } from "~/components/runs/drawer-parts/steer";
import { Duration } from "~/components/runs/header";
import { ContextualActions } from "~/components/runs/intervention/contextual-actions";
import {
  EditAndRetry,
  type EditIntent,
  editApplies,
} from "~/components/runs/intervention/edit-and-retry";
import { ResultMessage } from "~/components/runs/result-message";
import { RunSummary } from "~/components/runs/summary";
import { Conversation } from "~/components/runs/transcript/conversation";
import { UsageFact } from "~/components/runs/usage";
import { RunVerdict } from "~/components/runs/verdict";
import { RunWho } from "~/components/runs/who";
import { TextTooltip } from "~/components/text-tooltip";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "~/components/ui/sheet";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "~/components/ui/tabs";
import { Tooltip, TooltipContent, TooltipTrigger } from "~/components/ui/tooltip";
import { useOpenRun } from "~/hooks/use-open-run";
import { useProjectLinks } from "~/hooks/use-project-links";
import { useShowsView } from "~/hooks/use-web-pages";
import { useEarlierTranscript } from "~/hooks/runs/transcript";
import { useRunReader } from "~/hooks/runs/reader";
import { overviewQuery, projectForRepository, projectId } from "~/lib/overview";
import { runHeaderItems, runItem } from "~/lib/runs/item";
import { runDetailQuery } from "~/lib/runs/queries";
import { resultParts, runVerdict } from "~/lib/runs/result";
import { loadingRun, loopPausedLabel, openRunPage, openedTitle, runTabs } from "~/lib/runs/strings";
import { dayTimeLabel, loopShortName } from "~/lib/strings";

const RUN_TABS = ["result", "transcript", "prompt", "trigger"] as const;
type RunTab = (typeof RUN_TABS)[number];

type RunTranscriptProps = { readonly detail: RunDetailView; readonly active: boolean };

/** The Run's transcript reader, as the Run page shows it. */
const RunTranscript = ({ detail, active }: RunTranscriptProps) => {
  const { document, through, revision } = useRunReader(detail);
  const earlier = useEarlierTranscript(detail.run.id);
  return (
    <Conversation
      runId={detail.run.id}
      document={document}
      through={through}
      revision={revision}
      runTask={detail.run.task}
      history={{
        cursors: detail.earlierTranscript,
        loading: earlier.isPending,
        error: earlier.isError ? earlier.error.message : null,
        load: (cursor) => earlier.mutate(cursor),
      }}
      active={active}
      request={null}
      onReading={() => undefined}
    />
  );
};

type RunDrawerBodyProps = {
  readonly detail: RunDetailView;
  readonly overview: NavigationView;
};

/**
 * A Run in the drawer: its loop and verdict, its Task, agent and times, then its result, transcript,
 * prompt and trigger as tabs, and a box that messages the supervisor about it.
 */
const RunDrawerBody = ({ detail, overview }: RunDrawerBodyProps) => {
  const { run } = detail;
  const projectLinks = useProjectLinks();
  const openRun = useOpenRun();
  const steers = useShowsView("conversations");
  const [tab, setTab] = useState<RunTab>("result");
  const [editing, setEditing] = useState<EditIntent | null>(null);
  const item = runItem(run, overview, detail.eventPayload);
  const { heading, title: taskTitle } = runHeaderItems(
    run,
    item,
    taskCard(overview, run.itemKey),
    detail.settledItemState,
  );
  const project = projectForRepository(overview.projects, run.repository);
  const result = resultParts(run.resultMessage ?? "");
  const verdict = runVerdict(run, result.outcome);
  const panel = "min-h-0 flex-1 overflow-y-auto px-5 pt-2 pb-4";
  return (
    <RepositoryReferences repository={run.repository}>
      <SheetHeader variant="floating">
        <SheetTitle variant="display">
          <span className="wrap-anywhere">{loopShortName(run.loop)}</span>
          <RunVerdict verdict={verdict} className="text-sm" />
        </SheetTitle>
        <SheetDescription className="sr-only">
          Run {run.id} of {run.loop} on {run.repository}
        </SheetDescription>
        {Option.match(heading, {
          onNone: () => null,
          onSome: (origin) => (
            <TextTooltip text={Option.getOrUndefined(taskTitle)} repeats>
              <Link
                {...projectLinks.task(run.repository, String(origin.number))}
                className="min-w-0 rounded-sm text-muted-foreground outline-none hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring/70 focus-visible:outline-solid"
              >
                <ItemHeading
                  variant="row"
                  linked={false}
                  tooltip={false}
                  item={heading}
                  title={Option.getOrElse(taskTitle, () => "")}
                  className="font-normal"
                />
              </Link>
            </TextTooltip>
          ),
        })}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
          <RunWho agent={run.agent} brain={run.attempts.at(-1)?.brain ?? run.agentBrain} />
          <TextTooltip text={openedTitle(run.openedAt)}>
            <time dateTime={run.openedAt} className="font-mono tabular-nums">
              {dayTimeLabel(run.openedAt)}
            </time>
          </TextTooltip>
          {detail.worker !== null && <Duration duration={detail.duration} />}
          {detail.usage.sessions.length > 0 && (
            <UsageFact usage={detail.usage} attempts={run.attempts} />
          )}
        </div>
        {run.loopPaused && <p className="text-xs text-muted-foreground">{loopPausedLabel}</p>}
        {run.approvalReason !== null && (
          <p className="text-xs text-muted-foreground wrap-anywhere">{run.approvalReason}</p>
        )}
        <ContextualActions detail={detail} onEdit={setEditing} openRun={openRun} />
      </SheetHeader>
      <Tabs
        value={tab}
        onValueChange={(value) => setTab(RUN_TABS.find((key) => key === value) ?? "result")}
        className="min-h-0 flex-1"
      >
        <div className="shrink-0 border-b px-5 pb-3">
          <TabsList>
            {RUN_TABS.map((key) => (
              <TabsTrigger key={key} value={key}>
                {runTabs[key]}
              </TabsTrigger>
            ))}
          </TabsList>
        </div>
        <TabsContent value="result" className="flex min-h-0 flex-1 flex-col">
          <div className={`${panel} space-y-5`}>
            {editing !== null && editApplies(run, editing) && (
              <EditAndRetry
                key={`${run.id}:${editing}`}
                run={run}
                intent={editing}
                close={() => setEditing(null)}
                openRun={openRun}
              />
            )}
            {/* The header shows the outcome, so a succeeded Run shows its message alone. */}
            {run.state._tag === "Succeeded" ? (
              <ResultMessage result={result} />
            ) : (
              <RunSummary detail={detail} />
            )}
          </div>
        </TabsContent>
        <TabsContent value="transcript" keepMounted className="flex min-h-0 flex-1 flex-col">
          <RunTranscript detail={detail} active={tab === "transcript"} />
        </TabsContent>
        <TabsContent value="prompt" className="flex min-h-0 flex-1 flex-col">
          <div className={panel}>
            <Markdown className="text-md wrap-anywhere">{run.task}</Markdown>
          </div>
        </TabsContent>
        <TabsContent value="trigger" className="flex min-h-0 flex-1 flex-col">
          <EventDocument detail={detail} titled={false} />
        </TabsContent>
      </Tabs>
      {steers && project !== undefined && (
        <Steer
          run={run}
          project={projectId(project)}
          item={Option.getOrNull(Option.map(item, ({ number }) => number))}
        />
      )}
    </RepositoryReferences>
  );
};

type RunDrawerProps = {
  readonly runId: RunId;
  /** If `false`, the last Run stays mounted until the Sheet's exit transition ends. */
  readonly open: boolean;
  readonly close: () => void;
};

/** The Run drawer: a card beside the page, which stays usable, so another Run can be opened. */
export const RunDrawer = ({ runId, open, close }: RunDrawerProps) => {
  const projectLinks = useProjectLinks();
  const { data: overview } = useSuspenseQuery(overviewQuery());
  const queryClient = useQueryClient();
  const detail = useQuery({ ...runDetailQuery(queryClient, runId), enabled: open });
  const run = detail.data?.run;
  const popup = useRef<HTMLDivElement>(null);
  return (
    <Sheet
      open={open}
      modal={false}
      disablePointerDismissal
      onOpenChange={(next) => {
        if (!next) close();
      }}
    >
      <SheetContent
        ref={popup}
        initialFocus={popup}
        variant="floating"
        overlay={false}
        side="right"
      >
        {detail.data === undefined ? (
          <SheetHeader variant="floating">
            <SheetTitle>{loadingRun}</SheetTitle>
            <SheetDescription className="sr-only">{loadingRun}</SheetDescription>
            {detail.isError && <ErrorAlert message={detail.error.message} />}
          </SheetHeader>
        ) : (
          <RunDrawerBody key={runId} detail={detail.data} overview={overview} />
        )}
        {run !== undefined && (
          <Tooltip>
            <TooltipTrigger
              render={
                <ButtonLink
                  {...projectLinks.run(run.repository, run.id)}
                  search={{}}
                  viewTransition
                  aria-label={openRunPage}
                  variant="ghost"
                  size="icon-sm"
                  className="absolute top-4 right-11"
                />
              }
            >
              <ArrowsOutSimpleIcon aria-hidden="true" />
            </TooltipTrigger>
            <TooltipContent side="bottom">{openRunPage}</TooltipContent>
          </Tooltip>
        )}
      </SheetContent>
    </Sheet>
  );
};
