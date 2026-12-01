import { projectQuery } from "~/features/projects/queries";
import { projectTasksQuery } from "~/lib/tasks/queries";
import { administratorPermissions } from "@usine/core/access";
import { PermissionsContext, sessionQuery } from "~/lib/permissions";
import { AgentSessionId, ParentSession, TextOutput } from "@usine/core/agent/session";
import { SessionEvent } from "@usine/core/attempt/channel";
import { TranscriptSequence } from "@usine/engine/transcript";
import {
  RunSummaryView,
  AttemptSummaryView,
  DeskView,
  TranscriptEventView,
  TranscriptPageCursor,
} from "@usine/orchestrator/operator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { AgentName } from "@usine/core/agent";
import { Harness, BrainSpec, ModelId } from "@usine/core/agent/brain";
import { AttemptId, AttemptNumber, AttemptTask } from "@usine/core/attempt";
import { ItemKey, ItemNumber } from "@usine/core/item";
import { LoopName } from "@usine/core/loop";
import { SalvageRetained } from "@usine/core/attempt/salvage";
import { RepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { WorkerName } from "@usine/core/worker";
import {
  MachineView,
  MachineQuotaWait,
  AgentFailureView,
  GitHubPushFailureView,
  ApprovalNeed,
  AttemptView,
  BoardItemLink,
  BoardView,
  FactoryOverview,
  FailedAttemptView,
  ProjectView,
  ReadyOverview,
  RunDetailView,
  RunFailureNeed,
  RunView,
  LocalWorkerAccess,
} from "@usine/orchestrator/operator";
import { Option, Schema } from "effect";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { commands, page, userEvent } from "vitest/browser";
import { tooltipText } from "~/lib/testing/tooltip";
import { taskOverview, taskRepository } from "~/lib/tasks/fixture";
import { overviewQuery, attentionQuery, projectId } from "~/lib/overview";
import { deskQuery } from "~/lib/desk/queries";
import { runDetailQuery } from "~/lib/runs/queries";
import { invalidateChanges } from "~/lib/changes";
import { ChangeNotice } from "@usine/orchestrator/operator/http";
import { routeTree } from "~/route-tree.gen";
import "~/index.css";

declare module "vitest/browser" {
  interface BrowserCommands {
    loaderTranscriptResponses: (
      bodies: Readonly<Record<"cold" | "tail" | "empty" | "earlier" | "oldest", string>>,
    ) => Promise<void>;
    releaseEarlierTranscript: () => Promise<void>;
    loaderTranscriptRequests: () => Promise<
      ReadonlyArray<{ after: string | null; before: string | null; attempt: string | null }>
    >;
    failureResolutionResponses: (
      before: string,
      after: string,
      detailBefore: string,
      detailAfter: string,
      attemptId: string,
    ) => Promise<void>;
  }
}

const repository = RepositoryName.make("resolution/project");
const runId = RunId.make("resolution-run");
const attemptId = AttemptId.make("resolution-attempt");
const agent = AgentName.make("developer");
const loop = LoopName.make("implement");
const failure = AgentFailureView.make({ message: "Work was completed separately" });
const run = RunView.make({
  agentBrain: BrainSpec.make({
    harness: Harness.make("codex"),
    model: ModelId.make("test-model"),
    effort: "high",
  }),
  id: runId,
  itemKey: ItemKey.make("github:resolution/project:1"),
  repository,
  loop,
  agent,
  state: "Failed",
  loopPaused: false,
  openedAt: "2026-09-17T00:00:00Z",
  closedAt: "2026-09-17T00:20:00Z",
  task: "Complete the issue",
  attempts: [
    AttemptView.make({
      id: attemptId,
      number: AttemptNumber.make(1),
      worker: WorkerName.make("local"),
      workerAccess: LocalWorkerAccess.make(),
      brain: BrainSpec.make({
        harness: Harness.make("codex"),
        model: ModelId.make("test"),
        effort: "high",
      }),
      task: AttemptTask.make("Complete the issue"),
      agent,
      operatorIntervened: false,
      startedAt: "2026-09-17T00:00:00Z",
      outcome: FailedAttemptView.make({ failure }),
      endedAt: "2026-09-17T00:20:00Z",
      salvage: null,
    }),
  ],
  approval: null,
  runAgain: null,
  resultMessage: null,
  pullRequestUrl: null,
  canApprove: false,
  canCancel: false,
  canRunAgain: false,
  canRetry: true,
  canResolveFailure: true,
});
const unrelated = ApprovalNeed.make({
  id: "other-approval",
  repository: RepositoryName.make("another/project"),
  runId: RunId.make("other-run"),
  loop,
  item: BoardItemLink.make({
    itemKey: ItemKey.make("github:another/project:7"),
    kind: "issue",
    number: ItemNumber.make(7),
    title: "Write the release notes",
    url: "https://github.com/another/project/issues/7",
    state: "issue-open",
  }),
});


const dumpDocument = (label: string) => console.log(`DOC ${label} html=${JSON.stringify([...document.documentElement.attributes].map((a) => [a.name, a.value]))} body=${JSON.stringify([...document.body.attributes].map((a) => [a.name, a.value]))} children=${JSON.stringify([...document.body.children].map((c) => c.tagName + "." + c.className.slice(0, 40) + "[" + c.childElementCount + "]"))} anims=${JSON.stringify(document.getAnimations().map((a) => [(a as any).animationName ?? (a as any).transitionProperty, (a.effect as KeyframeEffect | null)?.target?.tagName, (a.effect as KeyframeEffect | null)?.pseudoElement, a.playState]))} scrollY=${window.scrollY}`);
const HIDE = "*{transition:none!important}";
it("links the tasks that a run's outcome and transcript name, in the drawer and on the run page", async () => {
  const id = RunId.make("references-run");
  const named = RunView.make({
    ...run,
    id,
    repository: taskRepository,
    attempts: run.attempts.map((attempt) =>
      AttemptView.make({
        ...attempt,
        outcome: FailedAttemptView.make({
          failure: AgentFailureView.make({ message: "Blocked by #12." }),
        }),
      }),
    ),
  });
  const parent = ParentSession.make({
    id: AgentSessionId.make("references-parent"),
    agent,
    brain: run.agentBrain,
  });
  const overview = taskOverview();
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  queryClient.setQueryData(sessionQuery().queryKey, { permissions: administratorPermissions });
  queryClient.setQueryData(overviewQuery().queryKey, overview);
  queryClient.setQueryData(attentionQuery().queryKey, overview);
  queryClient.setQueryData(
    deskQuery().queryKey,
    DeskView.make({ running: [], notMoving: [], lastOutcomes: [], workers: [], polls: [] }),
  );
  for (const project of overview.projects) {
    queryClient.setQueryData(projectQuery(projectId(project)).queryKey, project);
    queryClient.setQueryData(projectTasksQuery(projectId(project)).queryKey, project);
  }
  queryClient.setQueryData(
    runDetailQuery(queryClient, id).queryKey,
    RunDetailView.make({
      run: named,
      agentDefinitionChanged: false,
      eventDedupKey: "event",
      eventPayload: {},
      transcript: [
        TranscriptEventView.make({
          sequence: TranscriptSequence.make(1),
          attemptId,
          receivedAt: "2026-09-17T00:10:00Z",
          direction: "outbound",
          payload: SessionEvent.make({
            event: TextOutput.make({ session: parent, text: "Planned in #40." }),
          }),
        }),
      ],
      sessionState: [],
      earlierTranscript: [],
    }),
  );
  const router = createRouter({
    routeTree,
    context: { queryClient },
    history: createMemoryHistory({ initialEntries: [`/projects/basaltbytes-usine?run=${id}`] }),
  });
  await router.load();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    flushSync(() =>
      root.render(
        <PermissionsContext.Provider value={administratorPermissions}>
          <QueryClientProvider client={queryClient}>
            <RouterProvider router={router} />
          </QueryClientProvider>
        </PermissionsContext.Provider>,
      ),
    );
    const drawer = page.getByRole("dialog");
    const blocked = drawer.getByText(/Blocked by/u).getByRole("link");
    await expect
      .element(blocked)
      .toHaveAttribute(
        "href",
        "/projects/basaltbytes-usine/tasks/12?repository=basaltbytes%2Fusine",
      );
    await expect.element(blocked).toMatchTextContent("Document the cycle budget reset");
    await drawer.getByRole("link", { name: "Open run page", exact: true }).first().click();
    await expect
      .poll(() => router.state.location.pathname)
      .toBe(`/projects/basaltbytes-usine/runs/${id}`);
    const planned = page.getByText(/Planned in/u).getByRole("link");
    await expect
      .element(planned)
      .toHaveAttribute(
        "href",
        "/projects/basaltbytes-usine/tasks/40?repository=basaltbytes%2Fusine",
      );
    await expect.element(planned).toMatchTextContent("Rework the conversation reader");
  } finally {
    flushSync(() => root.unmount());
    queryClient.clear();
    host.remove();
  }
});

it("again links the tasks that a run's outcome and transcript name, in the drawer and on the run page", async () => {
  const id = RunId.make("references-run");
  const named = RunView.make({
    ...run,
    id,
    repository: taskRepository,
    attempts: run.attempts.map((attempt) =>
      AttemptView.make({
        ...attempt,
        outcome: FailedAttemptView.make({
          failure: AgentFailureView.make({ message: "Blocked by #12." }),
        }),
      }),
    ),
  });
  const parent = ParentSession.make({
    id: AgentSessionId.make("references-parent"),
    agent,
    brain: run.agentBrain,
  });
  const overview = taskOverview();
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  queryClient.setQueryData(sessionQuery().queryKey, { permissions: administratorPermissions });
  queryClient.setQueryData(overviewQuery().queryKey, overview);
  queryClient.setQueryData(attentionQuery().queryKey, overview);
  queryClient.setQueryData(
    deskQuery().queryKey,
    DeskView.make({ running: [], notMoving: [], lastOutcomes: [], workers: [], polls: [] }),
  );
  for (const project of overview.projects) {
    queryClient.setQueryData(projectQuery(projectId(project)).queryKey, project);
    queryClient.setQueryData(projectTasksQuery(projectId(project)).queryKey, project);
  }
  queryClient.setQueryData(
    runDetailQuery(queryClient, id).queryKey,
    RunDetailView.make({
      run: named,
      agentDefinitionChanged: false,
      eventDedupKey: "event",
      eventPayload: {},
      transcript: [
        TranscriptEventView.make({
          sequence: TranscriptSequence.make(1),
          attemptId,
          receivedAt: "2026-09-17T00:10:00Z",
          direction: "outbound",
          payload: SessionEvent.make({
            event: TextOutput.make({ session: parent, text: "Planned in #40." }),
          }),
        }),
      ],
      sessionState: [],
      earlierTranscript: [],
    }),
  );
  const router = createRouter({
    routeTree,
    context: { queryClient },
    history: createMemoryHistory({ initialEntries: [`/projects/basaltbytes-usine?run=${id}`] }),
  });
  await router.load();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    flushSync(() =>
      root.render(
        <PermissionsContext.Provider value={administratorPermissions}>
          <QueryClientProvider client={queryClient}>
            <RouterProvider router={router} />
          </QueryClientProvider>
        </PermissionsContext.Provider>,
      ),
    );
    const drawer = page.getByRole("dialog");
    const blocked = drawer.getByText(/Blocked by/u).getByRole("link");
    await expect
      .element(blocked)
      .toHaveAttribute(
        "href",
        "/projects/basaltbytes-usine/tasks/12?repository=basaltbytes%2Fusine",
      );
    await expect.element(blocked).toMatchTextContent("Document the cycle budget reset");
    { const st = document.createElement("style"); st.textContent = HIDE; document.head.append(st); await new Promise((r) => requestAnimationFrame(r)); dumpDocument("direct"); { const walk = (e: Element, d: number, path: string): void => { if (d > 7) return; console.log("TREE " + "  ".repeat(d) + path + " " + e.tagName + " slot=" + (e.getAttribute("data-slot") ?? "") + " cls=" + (typeof e.className === "string" ? e.className.slice(0, 80) : "") + " kids=" + e.childElementCount); [...e.children].forEach((c, i) => walk(c, d + 1, path + ">" + (i + 1))); }; walk(document.body.children[1]!, 0, "2"); } console.log("DIRECT VT"); await document.startViewTransition(() => {}).finished; console.log("DIRECT VT done"); st.remove(); if (Date.now() > 0) return; }
    await drawer.getByRole("link", { name: "Open run page", exact: true }).first().click();
    await expect
      .poll(() => router.state.location.pathname)
      .toBe(`/projects/basaltbytes-usine/runs/${id}`);
    const planned = page.getByText(/Planned in/u).getByRole("link");
    await expect
      .element(planned)
      .toHaveAttribute(
        "href",
        "/projects/basaltbytes-usine/tasks/40?repository=basaltbytes%2Fusine",
      );
    await expect.element(planned).toMatchTextContent("Rework the conversation reader");
  } finally {
    flushSync(() => root.unmount());
    queryClient.clear();
    host.remove();
  }
});

