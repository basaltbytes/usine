import { ArrowsOutSimpleIcon, XIcon } from "@phosphor-icons/react";
import { useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import type { RunId } from "@usine/core/run";
import type { NavigationView } from "@usine/api/overview";
import type { RunDetailView, RunView } from "@usine/api/run";
import { Option } from "effect";
import { useRef, useState } from "react";
import { ButtonLink } from "~/components/button-link";
import { ErrorAlert } from "~/components/error-alert";
import { Markdown } from "~/components/markdown";
import { RepositoryReferences } from "~/components/references/scope";
import { EventDocument } from "~/components/runs/documents";
import { Steer } from "~/components/runs/drawer-parts/steer";
import { RunHeader } from "~/components/runs/header/header";
import {
  EditAndRetry,
  type EditIntent,
  editApplies,
} from "~/components/runs/intervention/edit-and-retry";
import { SessionComposer } from "~/components/runs/intervention/session-composer";
import { ResultMessage } from "~/components/runs/result-message";
import { RunSummary } from "~/components/runs/summary";
import { Conversation } from "~/components/runs/transcript/conversation";
import { TextTooltip } from "~/components/text-tooltip";
import { Button } from "~/components/ui/button";
import {
  Sheet,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "~/components/ui/sheet";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "~/components/ui/tabs";
import { useOpenRun } from "~/hooks/use-open-run";
import { useProjectLinks } from "~/hooks/use-project-links";
import { useShowsView } from "~/hooks/use-web-pages";
import { useEarlierTranscript } from "~/hooks/runs/transcript";
import { useRunReader } from "~/hooks/runs/reader";
import { overviewQuery, projectForRepository, projectId } from "~/lib/overview";
import { runItem } from "~/lib/runs/item";
import { runDetailQuery } from "~/lib/runs/queries";
import { resultParts } from "~/lib/runs/result";
import { messagedSession } from "~/lib/runs/session-control";
import { closeDrawer, loadingRun, openRunPage, runTabs } from "~/lib/runs/strings";

const RUN_TABS = ["result", "transcript", "prompt", "trigger"] as const;
type RunTab = (typeof RUN_TABS)[number];

type RunTranscriptProps = { readonly detail: RunDetailView; readonly active: boolean };

/** The Run's transcript reader and the box that messages its agent, as the Run page shows them. */
const RunTranscript = ({ detail, active }: RunTranscriptProps) => {
  const { document, through, revision } = useRunReader(detail);
  const earlier = useEarlierTranscript(detail.run.id);
  const composer = messagedSession(document, null);
  return (
    <>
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
      {detail.run.can.intervene.allowed && composer !== undefined && (
        <div className="shrink-0 border-t px-4 py-3">
          <SessionComposer key={composer.key} runId={detail.run.id} session={composer} />
        </div>
      )}
    </>
  );
};

type WindowControlsProps = { readonly run: Pick<RunView, "id" | "repository"> };

/** The drawer's own buttons, after the run's menu. */
const WindowControls = ({ run }: WindowControlsProps) => {
  const projectLinks = useProjectLinks();
  return (
    <>
      <TextTooltip text={openRunPage} repeats>
        <ButtonLink
          {...projectLinks.run(run.repository, run.id)}
          search={{}}
          viewTransition
          aria-label={openRunPage}
          variant="ghost"
          tone="muted"
          size="icon-sm"
        >
          <ArrowsOutSimpleIcon aria-hidden="true" />
        </ButtonLink>
      </TextTooltip>
      <TextTooltip text={closeDrawer} repeats>
        <SheetClose
          aria-label={closeDrawer}
          render={<Button variant="ghost" tone="muted" size="icon-sm" />}
        >
          <XIcon aria-hidden="true" />
        </SheetClose>
      </TextTooltip>
    </>
  );
};

type RunDrawerBodyProps = {
  readonly detail: RunDetailView;
  readonly overview: NavigationView;
};

/**
 * A Run in the drawer: its header, then its result, transcript, prompt and trigger as tabs, and a
 * box that messages the supervisor about it.
 */
const RunDrawerBody = ({ detail, overview }: RunDrawerBodyProps) => {
  const { run } = detail;
  const openRun = useOpenRun();
  const steers = useShowsView("conversations");
  const [tab, setTab] = useState<RunTab>("result");
  const [editing, setEditing] = useState<EditIntent | null>(null);
  const item = runItem(run, overview, detail.eventPayload);
  const project = projectForRepository(overview.projects, run.repository);
  const result = resultParts(run.resultMessage ?? "");
  const panel = "min-h-0 flex-1 overflow-y-auto px-4 pt-2 pb-4";
  return (
    <RepositoryReferences repository={run.repository}>
      <SheetDescription className="sr-only">
        Run {run.id} of {run.loop} on {run.repository}
      </SheetDescription>
      <RunHeader
        detail={detail}
        overview={overview}
        placement="drawer"
        shared
        onEdit={(intent) => {
          setTab("result");
          setEditing(intent);
        }}
        openRun={openRun}
        showTrigger={() => setTab("trigger")}
        windowControls={<WindowControls run={run} />}
      />
      <Tabs
        value={tab}
        onValueChange={(value) => setTab(RUN_TABS.find((key) => key === value) ?? "result")}
        className="min-h-0 flex-1"
      >
        <div className="shrink-0 border-b px-4 pb-3">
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
  const { data: overview } = useSuspenseQuery(overviewQuery());
  const queryClient = useQueryClient();
  const detail = useQuery({ ...runDetailQuery(queryClient, runId), enabled: open });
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
        // The run's header has its own Close, after its menu.
        showCloseButton={detail.data === undefined}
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
      </SheetContent>
    </Sheet>
  );
};
