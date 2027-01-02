// @module-tag timing
import { brainView } from "@usine/api/brain";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  AttemptView,
  LocalWorkerAccess,
  ReconnectionView,
  RunDetailView,
  RunView,
} from "@usine/api/run";
import { coreMessage } from "@usine/api/messages";
import { AgentName } from "@usine/core/agent";
import { BrainSpec, Effort, Harness, ModelId } from "@usine/core/agent/brain";
import { AttemptId, AttemptNumber, AttemptTask } from "@usine/core/attempt";
import { ItemKey, ItemRef } from "@usine/core/item";
import { PluginName, StreamName } from "@usine/core/plugin";
import { Option } from "effect";
import { LoopName } from "@usine/core/loop";
import { RepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { WorkerName } from "@usine/core/worker";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { page, userEvent } from "vitest/browser";
import { RunHeader } from "~/components/runs/header/header";
import { TextTooltipProvider } from "~/components/text-tooltip";
import { Outline } from "~/features/runs/components/outline/outline";
import { connectionQuery, type ConnectionState } from "~/lib/changes";
import { readerDocument } from "~/lib/runs/transcript/document/model";
import { projectTranscript } from "~/lib/runs/transcript/model";
import { WithRouter } from "~/lib/testing/memory-router";
import { runCan } from "~/lib/testing/run-can";
import { runState } from "~/lib/testing/run-state";
import "~/index.css";

const resumedLine = "Resumed; the command in progress was stopped";

const detail = (
  reconnecting: boolean,
  reattachedAt: string | null,
  failedTry: RunView["reconnecting"] = null,
) => {
  const brain = BrainSpec.make({
    harness: Harness.make("codex"),
    model: ModelId.make("gpt-5"),
    options: { effort: Effort.make("high") },
  });
  const attempt = AttemptView.make({
    id: AttemptId.make("attempt-1"),
    number: AttemptNumber.make(1),
    worker: WorkerName.make("local"),
    workerAccess: LocalWorkerAccess.make(),
    brain: brainView(brain),
    task: AttemptTask.make("Fix issue 33."),
    agent: AgentName.make("developer"),
    operatorIntervened: false,
    startedAt: "2026-09-01T12:00:00.000Z",
    outcome: null,
    endedAt: null,
    salvage: null,
    reattachedAt,
    reattachedLine: reattachedAt === null ? null : resumedLine,
  });
  const repository = RepositoryName.make("basaltbytes/usine");
  const itemKey = ItemKey.make('["github","basaltbytes/usine",33]');
  return RunDetailView.make({
    agentDefinitionChanged: false,
    run: RunView.make({
      item: ItemRef.make({
        key: itemKey,
        source: PluginName.make("github"),
        stream: StreamName.make("github.issue"),
        label: "basaltbytes/usine#33",
        url: Option.some(new URL("https://github.com/basaltbytes/usine/issues/33")),
      }),
      agentBrain: brainView(brain),
      id: RunId.make("run-33"),
      itemKey,
      loop: LoopName.make("start-dev"),
      repository,
      agent: AgentName.make("developer"),
      state: runState("Running"),
      loopPaused: false,
      openedAt: "2026-09-01T11:59:00.000Z",
      closedAt: null,
      task: "Fix issue 33.",
      attempts: [attempt],
      approval: null,
      runAgain: null,
      resultMessage: null,
      pullRequestUrl: null,
      can: runCan({}),
      reconnection: ReconnectionView.make({ line: "Reconnecting", active: reconnecting }),
      reconnecting: failedTry,
    }),
    eventDedupKey: "event",
    eventPayload: { number: 33, title: "Board lanes" },
    transcript: [],
    sessionState: [],
    earlierTranscript: [],
  });
};

it("keeps a run running and reconnecting through a restart, then says that it resumed", async () => {
  const host = document.createElement("div");
  host.className = "dark bg-background text-foreground p-6";
  document.body.append(host);
  const root = createRoot(host);
  const client = new QueryClient();
  const show = (connection: ConnectionState, view: RunDetailView) => {
    client.setQueryData(connectionQuery().queryKey, connection);
    flushSync(() =>
      root.render(
        <QueryClientProvider client={client}>
          <WithRouter>
            <TextTooltipProvider>
              <RunHeader
                detail={view}
                overview={undefined}
                placement="page"
                shared={false}
                onEdit={() => {}}
                openRun={() => {}}
                showTrigger={() => {}}
              />
              <Outline
                run={view.run}
                eventPreview="Issue #33"
                document={readerDocument(
                  projectTranscript([], view.run.attempts, [], new Set(), (harness) => harness),
                  view.run.attempts,
                  [],
                  String,
                )}
                selection={{ _tag: "Event" }}
                reading={null}
                composerSession={null}
                onSelect={() => {}}
                onCheckpoint={() => {}}
                errors={null}
              />
            </TextTooltipProvider>
          </WithRouter>
        </QueryClientProvider>,
      ),
    );
  };
  const running = page.getByRole("button", { name: /^Running/u });
  const reconnecting = page.getByRole("button", { name: /^Reconnecting/u });
  try {
    show("connected", detail(false, null));
    await expect.element(running).toBeVisible();

    // The page lost the old server, and then reads the new one before the attempt resumed.
    show("disconnected", detail(false, null));
    await expect.element(reconnecting).toBeVisible();
    await expect.element(running).not.toBeInTheDocument();
    show("connected", detail(true, null));
    await expect.element(reconnecting).toBeVisible();

    // Once a try to reattach failed, the state's card says so with the error.
    const error = "GitHub answered with status 502.";
    show(
      "connected",
      detail(true, null, coreMessage("run.reconnecting", { worker: "local", error })),
    );
    await userEvent.hover(reconnecting);
    await expect.element(page.getByText(`Last error: ${error}`, { exact: false })).toBeVisible();
    await userEvent.unhover(reconnecting);

    show("connected", detail(false, "2026-09-01T12:10:00.000Z"));
    await expect.element(page.getByText(resumedLine, { exact: true })).toBeVisible();
    await expect.element(reconnecting).not.toBeInTheDocument();
    await expect.element(running).toBeVisible();
  } finally {
    flushSync(() => root.unmount());
    client.clear();
    host.remove();
  }
});
