import { runCan } from "~/lib/testing/run-can";
import { projectQuery } from "~/features/projects/queries";
import { completion } from "~/lib/needs-you/fixture";
import { projectTasksQuery } from "~/lib/tasks/queries";
import { administratorPermissions } from "@usine/core/access";
import { PermissionsContext, sessionQuery } from "~/lib/permissions";
import { AgentSessionId, ParentSession, TextOutput } from "@usine/core/agent/session";
import { SessionEvent } from "@usine/core/attempt/channel";
import { TranscriptSequence, AttemptId, AttemptNumber, AttemptTask } from "@usine/core/attempt";
import { RunSummaryView, AttemptSummaryView } from "@usine/api/run";
import { DeskView } from "@usine/api/desk";
import { TranscriptEventView, TranscriptPageCursor } from "@usine/api/transcript";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { AgentName } from "@usine/core/agent";
import { Harness, BrainSpec, ModelId } from "@usine/core/agent/brain";
import { ItemKey, ItemNumber } from "@usine/core/item";
import { LoopName } from "@usine/core/loop";
import { SalvageRetained } from "@usine/core/attempt/salvage";
import { RepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { WorkerName } from "@usine/core/worker";
import { MachineView, MachineQuotaWait } from "@usine/api/workers";
import {
  AgentFailureView,
  GitHubPushFailureView,
  AttemptView,
  FailedAttemptView,
  SucceededAttemptView,
  RunDetailView,
  RunView,
  LocalWorkerAccess,
} from "@usine/api/run";
import { ApprovalNeed, RunFailureNeed } from "@usine/api/needs";
import { BoardItemLink, BoardView } from "@usine/api/board";
import { FactoryOverview, ProjectView, ReadyOverview } from "@usine/api/overview";
import { Option, Schema } from "effect";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterAll, beforeAll, expect, it } from "vitest";
import { commands, page, userEvent } from "vitest/browser";
import { tooltipText } from "~/lib/testing/tooltip";
import { taskOverview, taskRepository } from "~/lib/tasks/fixture";
import { overviewQuery, attentionQuery, projectId } from "~/lib/overview";
import { deskQuery } from "~/lib/desk/queries";
import { runDetailQuery } from "~/lib/runs/queries";
import { invalidateChanges } from "~/lib/changes";
import { ChangeNotice } from "@usine/api/changes";
import { ConversationView } from "@usine/api/conversation";
import { defaultFormat } from "@usine/core/conversation";
import {
  ada,
  conversationId,
  conversationOf,
  conversationServer,
  encodedResponse,
  queued,
} from "~/lib/conversations/fixture";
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

const network = globalThis.fetch.bind(globalThis);
/** Answers the page's requests; a test replaces it to serve a group of the API itself. */
let answer: typeof network = network;
// The development server proxies /api to a local instance if one runs. It answers 401 to a request
// that no test stubs, which sends the page to /sign-in and disconnects the test. Such a request
// fails here as it does without an instance.
globalThis.fetch = async (input, init) => {
  const response = await answer(input, init);
  return response.status === 401 ? new Response("{}", { status: 500 }) : response;
};

// In Chromium 159, a view transition started from the drawer's Open run page link crashes the
// renderer of the test iframe, so these tests open the run page without one.
beforeAll(() => {
  Object.defineProperty(document, "startViewTransition", { configurable: true, value: undefined });
});
afterAll(() => {
  Reflect.deleteProperty(document, "startViewTransition");
});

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
  failureUnresolved: true,
  can: runCan({
    approve: false,
    cancel: false,
    runAgain: false,
    retry: true,
    retryWithCurrentAgent: true,
    editAndRetry: true,
    resolveFailure: true,
  }),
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
  ...completion("other-approval", {
    severity: "information",
    title: `${loop}: approval needed`,
    message: "Write the release notes",
  }),
});

it("resolves a failure from Needs attention while retaining unrelated attention, failed history, and retry, and shows why a retry is refused", async () => {
  const before = ReadyOverview.make({
    webPages: "all",
    projects: [
      ProjectView.make({
        repository,
        status: "needs-you",
        runs: [
          RunSummaryView.make({
            ...run,
            attempts: run.attempts.map((attempt) => AttemptSummaryView.make(attempt)),
          }),
        ],
        board: BoardView.make({ lanes: [], failures: [] }),
        labels: [],
        preflightFindings: [],
      }),
    ],
    loops: [],
    needsYou: [
      RunFailureNeed.make({
        id: "failure",
        repository,
        runId,
        loop,
        failure,
        ...completion("failure", {
          title: `${loop}: agent failure`,
          message: "Work was completed separately.",
        }),
      }),
      unrelated,
    ],
  });
  const resolvedRun = RunView.make({
    ...run,
    failureUnresolved: false,
    can: runCan({ resolveFailure: false }, run.can),
  });
  const after = ReadyOverview.make({
    ...before,
    needsYou: [unrelated],
    projects: before.projects.map((project) =>
      ProjectView.make({
        ...project,
        status: "clear",
        runs: [
          RunSummaryView.make({
            ...resolvedRun,
            attempts: resolvedRun.attempts.map((attempt) => AttemptSummaryView.make(attempt)),
          }),
        ],
      }),
    ),
  });
  const detail = RunDetailView.make({
    agentDefinitionChanged: false,
    run,
    eventDedupKey: "event",
    eventPayload: {},
    transcript: [],
    sessionState: [],
    earlierTranscript: [],
  });
  await commands.failureResolutionResponses(
    JSON.stringify(Schema.encodeSync(FactoryOverview)(before)),
    JSON.stringify(Schema.encodeSync(FactoryOverview)(after)),
    JSON.stringify(Schema.encodeSync(RunDetailView)(detail)),
    JSON.stringify(
      Schema.encodeSync(RunDetailView)(RunDetailView.make({ ...detail, run: resolvedRun })),
    ),
    attemptId,
  );
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClient.setQueryData(sessionQuery().queryKey, { permissions: administratorPermissions });
  const router = createRouter({
    routeTree,
    context: { queryClient },
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });

  const cachedOverview = queryClient.getQueryData(overviewQuery().queryKey);
  if (cachedOverview !== undefined)
    queryClient.setQueryData(attentionQuery().queryKey, cachedOverview);
  for (const project of cachedOverview?.projects ?? []) {
    queryClient.setQueryData(projectQuery(projectId(project)).queryKey, project);
    queryClient.setQueryData(projectTasksQuery(projectId(project)).queryKey, project);
  }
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
    await page
      .getByRole("region", { name: "Run failed (1)" })
      .getByRole("button", { name: "Details", exact: true })
      .click();
    await page.getByRole("button", { name: "More actions", exact: true }).click();
    await page.getByRole("menuitem", { name: "Mark resolved", exact: true }).click();
    await expect
      .element(page.getByRole("button", { name: "More actions", exact: true }))
      .not.toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "Retry", exact: true })).toBeEnabled();
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    await expect
      .element(
        page.getByText('run newer-run of loop "implement" is open on the same item', {
          exact: false,
        }),
      )
      .toBeVisible();
    const drawer = page.getByRole("dialog");
    const result = drawer.getByRole("tabpanel", { name: "Result", exact: true });
    await expect.element(result.getByText("Agent failure", { exact: true })).toBeVisible();
    await expect
      .element(result.getByText("Work was completed separately", { exact: false }))
      .toBeVisible();
    // Only the expand icon next to Close links to the Run page.
    const toPage = drawer.getByRole("link", { name: "Open run page", exact: true });
    await expect
      .element(toPage)
      .toHaveAttribute("href", "/projects/resolution-project/runs/resolution-run");
    await page.getByRole("button", { name: "Close", exact: true }).click();
    const needs = page.getByRole("region", { name: "Needs attention" });
    await expect
      .element(needs.getByRole("region", { name: "Run failed (1)", includeHidden: true }))
      .not.toBeInTheDocument();
    await expect
      .element(
        needs.getByRole("link", {
          name: /Write the release notes/,
          exact: true,
        }),
      )
      .toBeVisible();
    await expect.element(needs.getByRole("button", { name: "Approve", exact: true })).toBeVisible();
    await needs.getByRole("button", { name: /^Actions for/ }).click();
    await expect
      .element(page.getByRole("menuitem", { name: "Cancel run", exact: true }))
      .toBeVisible();
    expect(
      queryClient.getQueryData<ReadyOverview>(overviewQuery().queryKey)?.projects[0]?.status,
    ).toBe("clear");
  } finally {
    flushSync(() => root.unmount());
    queryClient.clear();
    host.remove();
  }
});

it("marks a closed issue in its drawer and refreshes the agent definition warning after configuration changes", async () => {
  const onIssue = RunView.make({
    ...run,
    itemKey: ItemKey.make('["github","resolution/project",1]'),
  });
  const overview = JSON.stringify(
    Schema.encodeSync(FactoryOverview)(
      ReadyOverview.make({
        webPages: "all",
        projects: [
          ProjectView.make({
            repository,
            status: "needs-you",
            runs: [
              RunSummaryView.make({
                ...onIssue,
                attempts: onIssue.attempts.map((attempt) => AttemptSummaryView.make(attempt)),
              }),
            ],
            board: BoardView.make({ lanes: [], failures: [] }),
            labels: [],
            preflightFindings: [],
          }),
        ],
        loops: [],
        needsYou: [unrelated],
      }),
    ),
  );
  const detail = JSON.stringify(
    Schema.encodeSync(RunDetailView)(
      RunDetailView.make({
        agentDefinitionChanged: false,
        run: onIssue,
        eventDedupKey: "event",
        eventPayload: {},
        transcript: [],
        sessionState: [],
        earlierTranscript: [],
        settledItemState: "issue-closed",
      }),
    ),
  );
  await commands.failureResolutionResponses(overview, overview, detail, detail, attemptId);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClient.setQueryData(sessionQuery().queryKey, { permissions: administratorPermissions });
  const router = createRouter({
    routeTree,
    context: { queryClient },
    history: createMemoryHistory({ initialEntries: [`/?run=${runId}`] }),
  });

  const cachedOverview = queryClient.getQueryData(overviewQuery().queryKey);
  if (cachedOverview !== undefined)
    queryClient.setQueryData(attentionQuery().queryKey, cachedOverview);
  for (const project of cachedOverview?.projects ?? []) {
    queryClient.setQueryData(projectQuery(projectId(project)).queryKey, project);
    queryClient.setQueryData(projectTasksQuery(projectId(project)).queryKey, project);
  }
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
    // The title is the loop and the verdict; the task, the agent, and the opened time follow.
    await expect
      .element(drawer.getByRole("heading", { name: "implement Failed", exact: true }))
      .toBeVisible();
    const task = drawer.getByRole("link", { name: /^Issue #1, closed/u });
    await expect
      .element(task)
      .toHaveAttribute(
        "href",
        "/projects/resolution-project/tasks/1?repository=resolution%2Fproject",
      );
    await expect.element(drawer.getByText("developer", { exact: true })).toBeVisible();
    expect(document.querySelector("[data-slot=sheet-header] time")?.getAttribute("datetime")).toBe(
      run.openedAt,
    );
    await expect
      .element(
        drawer
          .getByRole("tabpanel", { name: "Result", exact: true })
          .getByText("Agent failure", { exact: true }),
      )
      .toBeVisible();
    await drawer.getByRole("button", { name: "More actions", exact: true }).click();
    await expect
      .element(page.getByRole("menuitem", { name: "Mark resolved", exact: true }))
      .toBeVisible();
    await userEvent.keyboard("{Escape}");
    // The open drawer leaves the rest of the page to assistive technology.
    const needs = page.getByRole("region", { name: "Needs attention", exact: true });
    await expect
      .element(needs.getByRole("link", { name: /Write the release notes/, exact: true }))
      .toBeVisible();
    await expect
      .element(needs.getByRole("region", { name: "Run failed (1)", includeHidden: true }))
      .not.toBeInTheDocument();
    const warning = drawer.getByText("The loaded definition of developer has changed.", {
      exact: false,
    });
    await expect.element(warning).not.toBeInTheDocument();
    const changed = JSON.stringify(
      Schema.encodeSync(RunDetailView)(
        RunDetailView.make({
          ...Schema.decodeSync(Schema.fromJsonString(RunDetailView))(detail),
          agentDefinitionChanged: true,
        }),
      ),
    );
    await commands.failureResolutionResponses(overview, overview, changed, changed, attemptId);
    await invalidateChanges(
      queryClient,
      ChangeNotice.make({
        revision: 1,
        reset: false,
        changes: [{ kind: "configuration", id: "instance" }],
      }),
    );
    await expect.element(warning).toBeVisible();
  } finally {
    flushSync(() => root.unmount());
    queryClient.clear();
    host.remove();
  }
});

it("refreshes an open queued run during machine preparation and quota backoff", async () => {
  const queued = RunView.make({
    ...run,
    state: "Queued",
    closedAt: null,
    attempts: [],
    failureUnresolved: false,
    can: runCan(
      { retry: false, retryWithCurrentAgent: false, editAndRetry: false, resolveFailure: false },
      run.can,
    ),
  });
  const machine = MachineView.make({
    worker: WorkerName.make("pool"),
    provider: "hetzner",
    state: "creating",
    id: null,
    runId,
    attemptId,
    since: "2026-09-17T00:00:00Z",
  });
  const detail = RunDetailView.make({
    run: queued,
    machine,
    agentDefinitionChanged: false,
    eventDedupKey: "event",
    eventPayload: {},
    transcript: [],
    sessionState: [],
    earlierTranscript: [],
  });
  const overview = ReadyOverview.make({
    webPages: "all",
    projects: [
      ProjectView.make({
        repository,
        status: "clear",
        runs: [
          RunSummaryView.make({
            ...queued,
            attempts: queued.attempts.map((attempt) => AttemptSummaryView.make(attempt)),
          }),
        ],
        board: BoardView.make({ lanes: [], failures: [] }),
        labels: [],
        preflightFindings: [],
      }),
    ],
    loops: [],
    needsYou: [],
  });
  const overviewJson = JSON.stringify(Schema.encodeSync(FactoryOverview)(overview));
  const serve = (next: RunDetailView) => {
    const json = JSON.stringify(Schema.encodeSync(RunDetailView)(next));
    return commands.failureResolutionResponses(overviewJson, overviewJson, json, json, attemptId);
  };
  await serve(detail);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClient.setQueryData(sessionQuery().queryKey, { permissions: administratorPermissions });
  const router = createRouter({
    routeTree,
    context: { queryClient },
    history: createMemoryHistory({ initialEntries: [`/?run=${runId}`] }),
  });
  await router.load();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const refresh = () =>
    invalidateChanges(
      queryClient,
      ChangeNotice.make({
        revision: 1,
        reset: false,
        changes: [{ kind: "run", id: runId }],
      }),
    );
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
    await expect.element(drawer.getByText(/^Creating a Hetzner machine,/)).toBeVisible();
    const preparing = RunDetailView.make({
      ...detail,
      machine: MachineView.make({ ...machine, state: "preparing" }),
    });
    await serve(preparing);
    await refresh();
    await expect.element(drawer.getByText(/^Preparing the attempt image,/)).toBeVisible();
    const message = "shared core limit exceeded";
    await serve(
      RunDetailView.make({
        ...detail,
        machine: null,
        run: RunView.make({
          ...queued,
          machineWait: MachineQuotaWait.make({ worker: machine.worker, message }),
        }),
      }),
    );
    await refresh();
    await expect.element(drawer.getByText(message, { exact: false }).first()).toBeVisible();
    await serve(preparing);
    await refresh();
    await expect
      .element(drawer.getByText(message, { exact: false }).first())
      .not.toBeInTheDocument();
    await expect.element(drawer.getByText(/^Preparing the attempt image,/)).toBeVisible();
  } finally {
    flushSync(() => root.unmount());
    queryClient.clear();
    host.remove();
  }
});

it("shares a direct-link drawer's transcript with the run page and merges earlier pages around a tail refetch", async () => {
  const id = RunId.make("loader-run");
  const viewed = RunView.make({ ...run, id });
  const parent = ParentSession.make({
    id: AgentSessionId.make("loader-parent"),
    agent,
    brain: run.agentBrain,
  });
  const message = (sequence: number) =>
    TranscriptEventView.make({
      sequence: TranscriptSequence.make(sequence),
      attemptId,
      receivedAt: "2026-09-17T00:10:00Z",
      direction: "outbound",
      payload: SessionEvent.make({
        event: TextOutput.make({ session: parent, text: `Transcript message ${sequence}` }),
      }),
    });
  const detail = (sequences: ReadonlyArray<number>, before: number | null) =>
    RunDetailView.make({
      run: viewed,
      agentDefinitionChanged: false,
      eventDedupKey: "event",
      eventPayload: {},
      transcript: sequences.map(message),
      sessionState: [],
      earlierTranscript:
        before === null
          ? []
          : [TranscriptPageCursor.make({ attemptId, before: TranscriptSequence.make(before) })],
    });
  const encode = (sequences: ReadonlyArray<number>, before: number | null) =>
    JSON.stringify(Schema.encodeSync(RunDetailView)(detail(sequences, before)));
  await commands.loaderTranscriptResponses({
    cold: encode([3, 4], 3),
    tail: encode([5], null),
    empty: encode([], null),
    earlier: encode([2], 2),
    oldest: encode([1], null),
  });
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  queryClient.setQueryData(
    overviewQuery().queryKey,
    ReadyOverview.make({
      webPages: "all",
      projects: [
        ProjectView.make({
          repository,
          status: "clear",
          runs: [
            RunSummaryView.make({
              ...viewed,
              attempts: viewed.attempts.map((attempt) => AttemptSummaryView.make(attempt)),
            }),
          ],
          board: BoardView.make({ lanes: [], failures: [] }),
          labels: [],
          preflightFindings: [],
        }),
      ],
      loops: [],
      needsYou: [],
    }),
  );
  queryClient.setQueryData(
    deskQuery().queryKey,
    DeskView.make({ running: [], notMoving: [], lastOutcomes: [], workers: [], polls: [] }),
  );
  const options = runDetailQuery(queryClient, id);
  queryClient.setQueryData(sessionQuery().queryKey, { permissions: administratorPermissions });
  const router = createRouter({
    routeTree,
    context: { queryClient },
    history: createMemoryHistory({ initialEntries: [`/projects/${repository}?run=${id}`] }),
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    const cachedOverview = queryClient.getQueryData(overviewQuery().queryKey);
    if (cachedOverview !== undefined)
      queryClient.setQueryData(attentionQuery().queryKey, cachedOverview);
    for (const project of cachedOverview?.projects ?? []) {
      queryClient.setQueryData(projectQuery(projectId(project)).queryKey, project);
      queryClient.setQueryData(projectTasksQuery(projectId(project)).queryKey, project);
    }
    await router.load();
    expect(queryClient.getQueryState(options.queryKey)?.error).toBeNull();
    expect(
      queryClient.getQueryData(options.queryKey)?.transcript.map(({ sequence }) => sequence),
    ).toEqual([3, 4]);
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
    await expect
      .element(
        drawer
          .getByRole("tabpanel", { name: "Result", exact: true })
          .getByText("Agent failure", { exact: true }),
      )
      .toBeVisible();
    // The drawer's Transcript tab reads the transcript that the loader fetched.
    await drawer.getByRole("tab", { name: "Transcript", exact: true }).click();
    await expect
      .element(
        drawer
          .getByRole("tabpanel", { name: "Transcript", exact: true })
          .getByText("Transcript message 4", { exact: true }),
      )
      .toBeVisible();
    await drawer.getByRole("link", { name: "Open run page", exact: true }).click();
    await expect.element(drawer).not.toBeInTheDocument();
    await expect
      .element(page.getByRole("button", { name: "Load earlier", exact: true }))
      .toBeVisible();
    expect(
      (await commands.loaderTranscriptRequests()).filter(
        ({ after, before }) => after === null && before === null,
      ),
    ).toHaveLength(1);
    await page.getByRole("button", { name: "Load earlier", exact: true }).click();
    await expect
      .poll(async () =>
        (await commands.loaderTranscriptRequests()).some(
          ({ before, attempt }) => before === "3" && attempt === attemptId,
        ),
      )
      .toBe(true);
    await queryClient.invalidateQueries({ queryKey: options.queryKey });
    await commands.releaseEarlierTranscript();
    await expect
      .poll(() => queryClient.getQueryData(options.queryKey)?.earlierTranscript[0]?.before)
      .toBe(2);
    await page.getByRole("button", { name: "Load earlier", exact: true }).click();
    await expect
      .element(page.getByRole("button", { name: "Load earlier", exact: true }))
      .not.toBeInTheDocument();
    expect(queryClient.getQueryState(options.queryKey)?.error).toBeNull();
    await expect
      .poll(() =>
        queryClient.getQueryData(options.queryKey)?.transcript.map(({ sequence }) => sequence),
      )
      .toEqual([1, 2, 3, 4, 5]);
    expect(await commands.loaderTranscriptRequests()).toContainEqual({
      after: null,
      before: "2",
      attempt: attemptId,
    });
    await expect
      .element(page.getByText("Transcript message 1", { exact: true }))
      .toBeInTheDocument();
    await expect
      .element(page.getByText("Transcript message 5", { exact: true }))
      .toBeInTheDocument();
  } finally {
    flushSync(() => root.unmount());
    queryClient.clear();
    host.remove();
  }
});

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
    const blocked = drawer
      .getByRole("tabpanel", { name: "Result", exact: true })
      .getByText(/Blocked by/u)
      .getByRole("link");
    await expect
      .element(blocked)
      .toHaveAttribute(
        "href",
        "/projects/basaltbytes-usine/tasks/12?repository=basaltbytes%2Fusine",
      );
    await expect.element(blocked).toMatchTextContent("Document the cycle budget reset");
    await drawer.getByRole("link", { name: "Open run page", exact: true }).click();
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

/** A Run of `taskOverview`'s project that passed, with a marked result and an issue as its trigger. */
const passedRun = (id: RunId) =>
  RunView.make({
    ...run,
    id,
    repository: taskRepository,
    loop: LoopName.make("basaltbytes-usine/review-pr"),
    itemKey: ItemKey.make('["github","basaltbytes/usine",12]'),
    state: "Succeeded",
    task: "Review the **cycle budget** change.",
    resultMessage: "[usine:outcome passed]\n\nThe reset is documented.\n\nNo change was needed.",
    attempts: run.attempts.map((attempt) =>
      AttemptView.make({ ...attempt, outcome: SucceededAttemptView.make({}) }),
    ),
    failureUnresolved: false,
    can: runCan(
      { retry: false, retryWithCurrentAgent: false, editAndRetry: false, resolveFailure: false },
      run.can,
    ),
  });

/**
 * Renders `taskOverview`'s project page with the drawer of `view` open, from a cache that requests
 * nothing. `member` is the signed-in member, or null for the local admin token.
 */
const openDrawer = async (view: RunView, member: typeof ada | null = null) => {
  const parent = ParentSession.make({
    id: AgentSessionId.make(`${view.id}-parent`),
    agent,
    brain: run.agentBrain,
  });
  const overview = taskOverview();
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  queryClient.setQueryData(sessionQuery().queryKey, {
    permissions: administratorPermissions,
    member,
  });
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
    runDetailQuery(queryClient, view.id).queryKey,
    RunDetailView.make({
      run: view,
      agentDefinitionChanged: false,
      eventDedupKey: "event",
      eventPayload: {
        number: 12,
        title: "Document the cycle budget reset",
        url: "https://github.com/basaltbytes/usine/issues/12",
        state: "OPEN",
        labels: { nodes: [{ name: "ready-for-agent" }] },
      },
      transcript: [
        TranscriptEventView.make({
          sequence: TranscriptSequence.make(1),
          attemptId,
          receivedAt: "2026-09-17T00:10:00Z",
          direction: "outbound",
          payload: SessionEvent.make({
            event: TextOutput.make({ session: parent, text: "Reading the budget docs." }),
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
    history: createMemoryHistory({
      initialEntries: [`/projects/basaltbytes-usine?run=${view.id}`],
    }),
  });
  await router.load();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  flushSync(() =>
    root.render(
      <PermissionsContext.Provider value={administratorPermissions}>
        <QueryClientProvider client={queryClient}>
          <RouterProvider router={router} />
        </QueryClientProvider>
      </PermissionsContext.Provider>,
    ),
  );
  return {
    router,
    close: () => {
      flushSync(() => root.unmount());
      queryClient.clear();
      host.remove();
    },
  };
};

it("shows a passed run's result without its outcome marker, and its transcript, prompt, and trigger under their tabs", async () => {
  const { close } = await openDrawer(passedRun(RunId.make("tabs-run")));
  try {
    const drawer = page.getByRole("dialog");
    // The title drops the loop's project, and the outcome is the verdict.
    await expect
      .element(drawer.getByRole("heading", { name: "review-pr Passed", exact: true }))
      .toBeVisible();
    const tabs = drawer.getByRole("tab");
    await expect
      .poll(() => tabs.elements().map((tab) => tab.textContent))
      .toEqual(["Result", "Transcript", "Prompt", "Trigger"]);
    const panel = (name: string) => drawer.getByRole("tabpanel", { name, exact: true });
    await expect
      .element(drawer.getByRole("tab", { name: "Result", exact: true }))
      .toHaveAttribute("aria-selected", "true");
    await expect
      .element(panel("Result").getByText("The reset is documented.", { exact: true }))
      .toBeVisible();
    await expect
      .element(panel("Result").getByText("No change was needed.", { exact: true }))
      .toBeVisible();
    expect(panel("Result").element().textContent).not.toContain("usine:outcome");

    await drawer.getByRole("tab", { name: "Transcript", exact: true }).click();
    await expect
      .element(panel("Transcript").getByText("Reading the budget docs.", { exact: true }))
      .toBeVisible();

    await drawer.getByRole("tab", { name: "Prompt", exact: true }).click();
    await expect.element(panel("Prompt")).toHaveTextContent("Review the cycle budget change.");
    await expect.element(panel("Prompt").getByText("cycle budget", { exact: true })).toBeVisible();

    await drawer.getByRole("tab", { name: "Trigger", exact: true }).click();
    await expect
      .element(
        panel("Trigger").getByText(
          "basaltbytes-usine/review-pr matched #12 Document the cycle budget reset",
          { exact: true },
        ),
      )
      .toBeVisible();
    await expect
      .element(panel("Trigger").getByText("ready-for-agent", { exact: true }))
      .toBeVisible();
    await expect
      .element(panel("Trigger").getByRole("heading", { name: "Trigger", exact: true }))
      .not.toBeInTheDocument();
  } finally {
    close();
  }
});

it("leaves the page behind clickable, stays open after a click outside, and closes on Escape", async () => {
  await page.viewport(1280, 900);
  const { router, close } = await openDrawer(passedRun(RunId.make("beside-run")));
  try {
    const drawer = page.getByRole("dialog");
    await expect
      .element(drawer.getByRole("heading", { name: "review-pr Passed", exact: true }))
      .toBeVisible();
    expect(document.querySelector("[data-slot=sheet-overlay]")).toBeNull();
    const sidebar = () => document.querySelector("[data-slot=sidebar]")?.getAttribute("data-state");
    expect(sidebar()).toBe("expanded");
    await page.getByRole("button", { name: "Toggle Sidebar", exact: true }).click();
    await expect.poll(sidebar).toBe("collapsed");
    await expect.element(drawer).toBeVisible();
    expect(router.state.location.search.run).toBe("beside-run");
    await userEvent.keyboard("{Escape}");
    await expect.element(drawer).not.toBeInTheDocument();
    expect(router.state.location.search.run).toBeUndefined();
  } finally {
    close();
  }
});

it("starts a conversation anchored to the run from the message box and opens it", async () => {
  const id = RunId.make("steer-run");
  const record = conversationOf(
    [{ turn: "t-1", member: ada, text: "Why was no change needed?", minute: 1, state: queued }],
    "review-pr run on #12",
  );
  const fake = conversationServer((url, init) => network(url, init));
  const started: Array<unknown> = [];
  answer = async (input, init) => {
    const { pathname } = new URL(String(input), globalThis.location.href);
    // The page reads the session again, so the member is served as well as cached.
    if (pathname === "/api/auth/session")
      return Response.json({ permissions: administratorPermissions, member: ada });
    if (pathname !== "/api/conversations" || init?.method !== "POST")
      return fake.fetch(input, init);
    started.push(await new Response(init.body).json());
    fake.server.conversations.set(record.conversation.id, record);
    return encodedResponse(ConversationView, record);
  };
  const { router, close } = await openDrawer(passedRun(id), ada);
  try {
    const box = page
      .getByRole("dialog")
      .getByPlaceholder("Message the supervisor about this run", { exact: true });
    await box.fill("Why was no change needed?");
    await userEvent.keyboard("{Enter}");
    await expect.poll(() => router.state.location.search.conversation).toBe(conversationId);
    expect(started).toEqual([
      {
        scope: { _tag: "Project", project: "basaltbytes-usine" },
        anchor: { kind: "run", reference: id },
        title: "basaltbytes-usine/review-pr run on #12",
        message: {
          body: `About the basaltbytes-usine/review-pr run ${id} on basaltbytes/usine:\n\nWhy was no change needed?`,
          format: defaultFormat,
          reply: { format: defaultFormat },
        },
      },
    ]);
  } finally {
    close();
    answer = network;
  }
});

it("shows no message box to a session without a member", async () => {
  const { close } = await openDrawer(passedRun(RunId.make("local-run")));
  try {
    const drawer = page.getByRole("dialog");
    await expect
      .element(drawer.getByRole("heading", { name: "review-pr Passed", exact: true }))
      .toBeVisible();
    await expect
      .element(drawer.getByPlaceholder("Message the supervisor about this run", { exact: true }))
      .not.toBeInTheDocument();
  } finally {
    close();
  }
});

it("shows the push refusal on the run page and in Needs attention alongside retained salvage", async () => {
  const message =
    "GitHub refused the push to resolution/project at refs/heads/usine/salvage/resolution-run/1 (HTTP 403). The token is a single-repository installation token. GitHub's message: Permission to resolution/project.git denied to usine-test[bot].";
  const pushFailure = GitHubPushFailureView.make({ message });
  const retained = SalvageRetained.make({
    path: "/worker/checkout",
    commit: Option.none(),
    message,
  });
  const failedRun = RunView.make({
    ...run,
    attempts: run.attempts.map((attempt) =>
      AttemptView.make({
        ...attempt,
        outcome: FailedAttemptView.make({ failure: pushFailure }),
        salvage: retained,
      }),
    ),
  });
  const overview = ReadyOverview.make({
    webPages: "all",
    projects: [
      ProjectView.make({
        repository,
        status: "needs-you",
        runs: [
          RunSummaryView.make({
            ...failedRun,
            attempts: failedRun.attempts.map((attempt) => AttemptSummaryView.make(attempt)),
          }),
        ],
        board: BoardView.make({ lanes: [], failures: [] }),
        labels: [],
        preflightFindings: [],
      }),
    ],
    loops: [],
    needsYou: [
      RunFailureNeed.make({
        id: "push-refused",
        repository,
        runId,
        loop,
        failure: pushFailure,
        ...completion("push-refused", { title: `${loop}: github refused push`, message }),
      }),
    ],
  });
  const detail = RunDetailView.make({
    agentDefinitionChanged: false,
    run: failedRun,
    eventDedupKey: "event",
    eventPayload: {},
    transcript: [],
    sessionState: [],
    earlierTranscript: [],
  });
  const overviewJson = JSON.stringify(Schema.encodeSync(FactoryOverview)(overview));
  const detailJson = JSON.stringify(Schema.encodeSync(RunDetailView)(detail));
  await commands.failureResolutionResponses(
    overviewJson,
    overviewJson,
    detailJson,
    detailJson,
    attemptId,
  );
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClient.setQueryData(sessionQuery().queryKey, { permissions: administratorPermissions });
  const router = createRouter({
    routeTree,
    context: { queryClient },
    history: createMemoryHistory({ initialEntries: [`/projects/${repository}/runs/${runId}`] }),
  });

  const cachedOverview = queryClient.getQueryData(overviewQuery().queryKey);
  if (cachedOverview !== undefined)
    queryClient.setQueryData(attentionQuery().queryKey, cachedOverview);
  for (const project of cachedOverview?.projects ?? []) {
    queryClient.setQueryData(projectQuery(projectId(project)).queryKey, project);
    queryClient.setQueryData(projectTasksQuery(projectId(project)).queryKey, project);
  }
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
    await page.getByRole("button", { name: "Needs attention (1)", exact: true }).click();
    const needs = page.getByRole("dialog", { name: "Needs attention 1" });
    await expect.element(needs.getByRole("button", { name: "Details", exact: true })).toBeVisible();
    expect(
      await tooltipText(needs.getByText("implement · resolution/project", { exact: false })),
    ).toBe(message);
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByText("GitHub refused push", { exact: true })).toBeVisible();
    await expect.element(page.getByText(message, { exact: true }).last()).toBeVisible();
    await expect.element(page.getByText("/worker/checkout", { exact: true })).toBeVisible();
  } finally {
    flushSync(() => root.unmount());
    queryClient.clear();
    host.remove();
  }
});
