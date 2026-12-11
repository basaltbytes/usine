import { Message, MessageCode } from "@usine/core/message";
import { allowed, refused } from "@usine/core/can";
import { adminAccess, adminSession } from "~/lib/testing/access";
import { runCan } from "~/lib/testing/run-can";
import { projectQuery } from "~/features/projects/queries";
import { completion } from "~/lib/needs-you/fixture";
import { projectTasksQuery } from "~/lib/tasks/queries";
import { AccessContext, sessionQuery } from "~/lib/permissions";
import { Harness, BrainSpec, ModelId } from "@usine/core/agent/brain";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { AttemptId, AttemptNumber } from "@usine/core/attempt";
import { WorkerName } from "@usine/core/worker";
import { AgentName } from "@usine/core/agent";
import { ItemKey, ItemNumber } from "@usine/core/item";
import { EventId } from "@usine/core/event";
import {
  CycleBudgetAsk,
  CycleBudgetAskId,
  CycleCount,
  CycleLimit,
  LoopCycleCount,
} from "@usine/core/cycle-budget";
import { LoopName, OutcomeName } from "@usine/core/loop";
import { RepositoryName } from "@usine/core/repository";
import { RunId, CiFixRun } from "@usine/core/run";
import {
  RunSummaryView,
  AttemptSummaryView,
  AgentFailureView,
  InfraFailureView,
  RunDetailView,
  RunView,
} from "@usine/api/run";
import {
  ApprovalNeed,
  OutcomePickView,
  RunFailureNeed,
  CycleBudgetNeed,
  UnresponsiveWorkerNeed,
  UnconfiguredWorkerNeed,
  WorkerPreflightNeed,
  type NeedView,
} from "@usine/api/needs";
import { BoardItemLink, BoardView } from "@usine/api/board";
import { FactoryOverview, ProjectView, ReadyOverview } from "@usine/api/overview";
import { Schema } from "effect";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { commands, page, userEvent } from "vitest/browser";
import { overviewQuery, attentionQuery, projectId } from "~/lib/overview";
import { routeTree } from "~/route-tree.gen";
import { NotificationTray } from "./notification-tray";
import "~/index.css";

declare module "vitest/browser" {
  interface BrowserCommands {
    approvalResponses: (
      before: string,
      after: string,
      detailBefore: string,
      detailAfter: string,
    ) => Promise<void>;
    answerApproval: (status: 200 | 409, body: string) => Promise<void>;
    lateOverviewRequests: () => Promise<number>;
    ciLabelsResponse: (status: 200 | 409, body: string) => Promise<void>;
    recordedCiLabels: () => Promise<Array<unknown>>;
    cycleResetResponse: (body: string) => Promise<void>;
  }
}

const repository = RepositoryName.make("approval/project");
const runId = RunId.make("approval-run");
const loop = LoopName.make("start-dev");
const approvalReason =
  "Approval required: condition evaluated to true. Label ready-for-agent was set by usine-phildl (Bot)";
const waiting = RunView.make({
  agentBrain: BrainSpec.make({
    harness: Harness.make("codex"),
    model: ModelId.make("test-model"),
    effort: "high",
  }),
  id: runId,
  itemKey: ItemKey.make("github:approval/project:367"),
  repository,
  loop,
  agent: AgentName.make("developer"),
  state: "Waiting",
  loopPaused: false,
  openedAt: "2026-10-21T14:40:00Z",
  closedAt: null,
  task: "Complete the issue",
  attempts: [],
  approval: null,
  approvalReason,
  runAgain: null,
  resultMessage: null,
  pullRequestUrl: null,
  failureUnresolved: false,
  can: runCan({
    approve: true,
    cancel: true,
    runAgain: false,
    retry: false,
    retryWithCurrentAgent: false,
    editAndRetry: false,
    resolveFailure: false,
  }),
});
const running = RunView.make({
  ...waiting,
  state: "Running",
  can: runCan({ approve: false }, waiting.can),
});
const approvalOf = (id: RunId, number: number, title: string) =>
  ApprovalNeed.make({
    id: `approval-${id}`,
    repository,
    runId: id,
    approvalReason,
    loop,
    item: BoardItemLink.make({
      itemKey: ItemKey.make(`github:approval/project:${number}`),
      kind: "issue",
      number: ItemNumber.make(number),
      title,
      url: `https://github.com/approval/project/issues/${number}`,
      state: "issue-open",
    }),
    ...completion(`approval-${id}`, {
      severity: "information",
      title: `${loop}: approval needed`,
      message: approvalReason,
    }),
  });
const approval = approvalOf(runId, 367, "Keep Needs attention current");
const unrelated = approvalOf(RunId.make("other-run"), 12, "Wait for the operator");
// The Project has no Runs, so the overview polls at its idle interval and the slow stub only
// receives the requests a test sends.
const overview = (needsYou: ReadonlyArray<NeedView>, runs: ReadonlyArray<RunView> = []) =>
  JSON.stringify(
    Schema.encodeSync(FactoryOverview)(
      ReadyOverview.make({
        webPages: "all",
        projects: [
          ProjectView.make({
            repository,
            status: "needs-you",
            runs: runs.map((run) =>
              RunSummaryView.make({
                ...run,
                attempts: run.attempts.map((attempt) => AttemptSummaryView.make(attempt)),
              }),
            ),
            board: BoardView.make({ lanes: [], failures: [] }),
            labels: [],
            preflightFindings: [],
          }),
        ],
        loops: [],
        needsYou,
      }),
    ),
  );
const detail = (run: RunView) =>
  JSON.stringify(
    Schema.encodeSync(RunDetailView)(
      RunDetailView.make({
        agentDefinitionChanged: false,
        run,
        eventDedupKey: "event",
        eventPayload: {},
        transcript: [],
        sessionState: [],
        earlierTranscript: [],
      }),
    ),
  );

let host: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;
beforeEach(async () => {
  await page.viewport(1280, 800);
  await commands.approvalResponses(
    overview([approval, unrelated]),
    overview([unrelated]),
    detail(waiting),
    detail(running),
  );
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  queryClient.setQueryData(sessionQuery().queryKey, adminSession);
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
  flushSync(() =>
    root.render(
      <AccessContext.Provider value={adminAccess}>
        <QueryClientProvider client={queryClient}>
          <RouterProvider router={router} />
        </QueryClientProvider>
      </AccessContext.Provider>,
    ),
  );
});
afterEach(() => {
  document.documentElement.classList.remove("dark");
  flushSync(() => root.unmount());
  queryClient.clear();
  host.remove();
});

// The open drawer hides the rest of the page, including Needs attention, from assistive technology.
const needs = page.getByRole("region", { name: "Needs attention", includeHidden: true });
const entry = (title: string) =>
  needs.getByRole("listitem", { includeHidden: true }).filter({ hasText: title });

it("holds the Run's approval in Needs attention while the drawer approves it, and drops it when the approve returns, before the slow overview refresh", async () => {
  const held = entry("#367 Keep Needs attention current");
  await expect.element(held.getByText(approvalReason, { exact: true })).toBeVisible();
  await held.getByRole("button", { name: /^Actions for/ }).click();
  await page.getByRole("menuitem", { name: "Open run", exact: true }).click();
  await expect
    .element(page.getByRole("dialog").getByText(approvalReason, { exact: true }))
    .toBeVisible();
  await page.getByRole("dialog").getByRole("button", { name: "Approve", exact: true }).click();
  await expect
    .element(held.getByRole("button", { name: "Approving…", includeHidden: true }))
    .toBeDisabled();
  await expect
    .element(
      entry("#12 Wait for the operator").getByRole("button", {
        name: "Approve",
        exact: true,
        includeHidden: true,
      }),
    )
    .toBeEnabled();
  await commands.answerApproval(200, '{"ok":true}');
  // Shorter than the 5 s overview refresh, which is still in flight.
  await expect.element(held, { timeout: 2_000 }).not.toBeInTheDocument();
  expect(queryClient.getQueryState(overviewQuery().queryKey)?.fetchStatus).toBe("fetching");
  await expect.element(entry("#12 Wait for the operator")).toBeInTheDocument();
  await expect
    .poll(() => queryClient.getQueryState(overviewQuery().queryKey)?.fetchStatus, {
      timeout: 10_000,
    })
    .toBe("idle");
  expect(await commands.lateOverviewRequests()).toBe(2);
  await expect.element(held).not.toBeInTheDocument();
  await expect.element(entry("#12 Wait for the operator")).toBeInTheDocument();
});

// Server response when the Run was already approved elsewhere.
const rejection = JSON.stringify({
  error: "RunOperationRejectedError",
  message: "Cannot approve Run approval-run while it is Running.",
});

it("explains in the drawer an approve refused because the Run was approved elsewhere", async () => {
  await entry("#367 Keep Needs attention current")
    .getByRole("button", { name: /^Actions for/ })
    .click();
  await page.getByRole("menuitem", { name: "Open run", exact: true }).click();
  const drawer = page.getByRole("dialog");
  await drawer.getByRole("button", { name: "Approve", exact: true }).click();
  await commands.answerApproval(409, rejection);
  await expect
    .element(drawer.getByText("Cannot approve Run approval-run while it is Running."), {
      timeout: 10_000,
    })
    .toBeVisible();
});

it("shows a silent worker's last answer and opens an affected run", async () => {
  const need = UnresponsiveWorkerNeed.make({
    id: "worker:remote",
    worker: WorkerName.make("remote"),
    lastAnsweredAt: "2026-10-28T14:35:00.000Z",
    attempts: [runId, RunId.make("other-run")].map((id, index) => ({
      runId: id,
      attemptId: AttemptId.make(`attempt-${index}`),
      attemptNumber: AttemptNumber.make(index + 1),
      repository,
      loop,
    })),
    ...completion("worker:remote", {
      title: "remote: worker not responding",
      message: "2 attempts are still running. Check the worker or open an affected run.",
    }),
  });
  await commands.approvalResponses(
    overview([need]),
    overview([need]),
    detail(running),
    detail(running),
  );
  await queryClient.invalidateQueries({ queryKey: overviewQuery().queryKey });
  const held = entry("remote");
  await expect.element(held.getByText(/2 attempts are still running/)).toBeVisible();
  await expect
    .element(held.getByText(/ago$/))
    .toHaveAttribute("datetime", "2026-10-28T14:35:00.000Z");
  await held.getByRole("button", { name: /^Actions for/ }).click();
  await expect
    .element(page.getByRole("menuitem", { name: "approval/project · start-dev · attempt 2" }))
    .toBeVisible();
  await expect.element(page.getByRole("menuitem", { name: "Cancel run" })).not.toBeInTheDocument();
  await userEvent.keyboard("{Escape}");
  for (const { width, height } of [
    { width: 1280, height: 800 },
    { width: 390, height: 844 },
  ]) {
    await page.viewport(width, height);
    await expect.element(held).toBeVisible();
    await expect.poll(() => document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
  }
  await held.getByRole("button", { name: /^Actions for/ }).click();
  await page.getByRole("menuitem", { name: "approval/project · start-dev · attempt 1" }).click();
  await expect.element(page.getByRole("dialog")).toBeVisible();
});

it("names the CI fix run that continues a failed run's work and opens it", async () => {
  const need = RunFailureNeed.make({
    id: "run-failure:approval-run:attempt-1",
    repository,
    runId,
    loop,
    failure: AgentFailureView.make({ message: "CI failed. Fix loop fix: CycleBlocked." }),
    fixRun: CiFixRun.make({ runId: RunId.make("fix-run-1047"), state: "Running" }),
    ...completion("run-failure:approval-run:attempt-1", {
      title: `${loop}: agent failure`,
      message: "Fix run fix-run- continues the work. CI failed. Fix loop fix: CycleBlocked.",
    }),
  });
  await commands.approvalResponses(
    overview([need]),
    overview([need]),
    detail(running),
    detail(running),
  );
  await queryClient.invalidateQueries({ queryKey: overviewQuery().queryKey });
  const held = entry("Fix run fix-run- continues the work");
  await expect.element(held).toBeVisible();
  await held.getByRole("button", { name: /^Actions for/ }).click();
  await page.getByRole("menuitem", { name: "Open fix run", exact: true }).click();
  await expect.element(page.getByRole("dialog")).toBeVisible();
});

it("applies the CI labels of a stalled CI wait and shows why CI hasn't passed yet", async () => {
  const need = RunFailureNeed.make({
    id: "run-failure:approval-run:attempt-1",
    repository,
    runId,
    loop,
    failure: InfraFailureView.make({
      message:
        "CI did not settle within 1800 seconds because GitHub Actions didn't finish these workflow runs.",
    }),
    unfinishedCiAttemptId: AttemptId.make("attempt-1"),
    ...completion("run-failure:approval-run:attempt-1", {
      title: `${loop}: infrastructure failure`,
      message:
        "CI did not settle within 1800 seconds because GitHub Actions didn't finish these workflow runs.",
    }),
  });
  await commands.approvalResponses(
    overview([need]),
    overview([need]),
    detail(running),
    detail(running),
  );
  const pending = `CI on head ${"a".repeat(40)} is still pending. usine applied no completion labels.`;
  await commands.ciLabelsResponse(
    409,
    JSON.stringify({ error: "CiNotPassedError", message: pending }),
  );
  await queryClient.invalidateQueries({ queryKey: overviewQuery().queryKey });
  const held = entry("start-dev");
  await held.getByRole("button", { name: "Apply CI labels" }).click();
  await expect.element(held.getByRole("alert")).toHaveTextContent(pending);
  expect(await commands.recordedCiLabels()).toEqual([{ attemptId: "attempt-1" }]);
  await held.getByRole("button", { name: /^Actions for/ }).click();
  await expect.element(page.getByRole("menuitem", { name: "Open run" })).toBeVisible();
});

it("offers the loop's outcomes for a report that named none", async () => {
  const need = RunFailureNeed.make({
    id: "run-failure:approval-run:attempt-1",
    repository,
    runId,
    loop,
    failure: AgentFailureView.make({
      message: "The final report has no outcome marker, so usine applied no outcome.",
    }),
    outcomePick: OutcomePickView.make({
      attemptId: AttemptId.make("attempt-1"),
      outcomes: [OutcomeName.make("passed"), OutcomeName.make("findings")],
    }),
    ...completion("run-failure:approval-run:attempt-1", {
      title: `${loop}: agent failure`,
      message: "The final report has no outcome marker, so usine applied no outcome.",
    }),
  });
  await commands.approvalResponses(
    overview([need]),
    overview([need]),
    detail(running),
    detail(running),
  );
  await queryClient.invalidateQueries({ queryKey: overviewQuery().queryKey });
  const held = entry("start-dev");
  await expect.element(held.getByText("Pick the outcome:")).toBeVisible();
  await expect.element(held.getByRole("button", { name: "passed", exact: true })).toBeVisible();
  await expect.element(held.getByRole("button", { name: "findings", exact: true })).toBeVisible();
  await expect
    .element(held.getByRole("button", { name: "Apply CI labels" }))
    .not.toBeInTheDocument();
});

it("offers no CI labels or fix run for a failure that didn't end a stalled CI wait or start a fix run", async () => {
  const need = RunFailureNeed.make({
    id: "run-failure:approval-run:attempt-1",
    repository,
    runId,
    loop,
    failure: AgentFailureView.make({ message: "CI failed. Fix loop fix: CycleBlocked." }),
    ...completion("run-failure:approval-run:attempt-1", {
      title: `${loop}: agent failure`,
      message: "CI failed. Fix loop fix: CycleBlocked.",
    }),
  });
  await commands.approvalResponses(
    overview([need]),
    overview([need]),
    detail(running),
    detail(running),
  );
  await queryClient.invalidateQueries({ queryKey: overviewQuery().queryKey });
  const held = entry("start-dev");
  await expect.element(held.getByRole("button", { name: "Details" })).toBeVisible();
  await expect
    .element(held.getByRole("button", { name: "Apply CI labels" }))
    .not.toBeInTheDocument();
  await expect.element(held.getByText(/continues the work/)).not.toBeInTheDocument();
  await held.getByRole("button", { name: /^Actions for/ }).click();
  await expect
    .element(page.getByRole("menuitem", { name: "Open fix run" }))
    .not.toBeInTheDocument();
});

const bell = (count: number) =>
  page.getByRole("button", { name: `Needs attention (${count})`, exact: true });
const tray = () => page.getByRole("dialog", { name: /^Needs attention/ });
const replaceNeeds = async (
  needsYou: ReadonlyArray<NeedView>,
  runs: ReadonlyArray<RunView> = [],
) => {
  await commands.approvalResponses(
    overview(needsYou, runs),
    overview(needsYou, runs),
    detail(waiting),
    detail(running),
  );
  await queryClient.invalidateQueries({ queryKey: overviewQuery().queryKey });
};

it("opens cycle-budget loop counts from Overview and the tray with the keyboard", async () => {
  await page.viewport(1280, 844);
  const need = CycleBudgetNeed.make({
    id: "cycle-budget:exhausted",
    itemLabel: "approval/project#367",
    itemUrl: "https://github.com/approval/project/issues/367",
    ask: CycleBudgetAsk.make({
      id: CycleBudgetAskId.make("exhausted"),
      itemKey: waiting.itemKey,
      repository,
      loop,
      limit: CycleLimit.make(3),
      counts: [
        LoopCycleCount.make({
          loop,
          admitted: CycleCount.make(3),
          completed: CycleCount.make(2),
        }),
        LoopCycleCount.make({
          loop: LoopName.make("review-pr"),
          admitted: CycleCount.make(1),
          completed: CycleCount.make(1),
        }),
      ],
    }).recordBlock(LoopName.make("review-pr"), EventId.make("blocked-review")),
    ...completion("cycle-budget:exhausted", {
      severity: "information",
      title: "Cycle budget exhausted on approval/project#367",
      message: "2 completed rounds. start-dev: 3 runs; review-pr: 1 run",
      actions: [["Open item", "https://github.com/approval/project/issues/367"]],
    }),
  });
  await replaceNeeds([need]);
  for (const surface of [needs, tray()]) {
    if (surface !== needs) await bell(1).click();
    const row = surface.getByRole("listitem").filter({ hasText: need.itemLabel });
    await expect
      .element(row.getByText("review-pr · approval/project", { exact: true }))
      .toBeVisible();
    await expect.element(row.getByRole("button", { name: "Reset cycle budget" })).toBeEnabled();
    const actions = row.getByRole("button", { name: /^Actions for/ });
    await expect.element(actions).toBeVisible();
    actions.element().focus();
    await userEvent.keyboard("{Enter}");
    await expect
      .element(page.getByRole("menuitem", { name: "Details", exact: true }))
      .toHaveFocus();
    await userEvent.keyboard("{Enter}");
    const details = page.getByRole("dialog", {
      name: "Cycle budget exhausted on approval/project#367",
      exact: true,
    });
    await expect.element(details).toBeVisible();
    await expect
      .element(
        details.getByText("2 completed rounds. start-dev: 3 runs; review-pr: 1 run", {
          exact: true,
        }),
      )
      .toBeVisible();
    expect(details.element().scrollWidth).toBeLessThanOrEqual(details.element().clientWidth);
    await expect.poll(() => details.element().getAnimations().length).toBe(0);
    await page.screenshot({
      path: `../../../../../.impeccable/review/cycle-budget-${surface === needs ? "overview" : "tray"}-1280.png`,
    });
    await userEvent.keyboard("{Escape}");
    await expect.element(details).not.toBeInTheDocument();
    await expect.element(actions).toHaveFocus();
    await expect.element(row.getByRole("button", { name: "Reset cycle budget" })).toBeEnabled();
  }
});

const replayNeed = CycleBudgetNeed.make({
  id: "cycle-budget:replayed",
  itemLabel: "approval/project#367",
  itemUrl: "https://github.com/approval/project/issues/367",
  ask: CycleBudgetAsk.make({
    id: CycleBudgetAskId.make("replayed"),
    itemKey: waiting.itemKey,
    repository,
    loop,
    limit: CycleLimit.make(3),
    counts: [
      LoopCycleCount.make({ loop, admitted: CycleCount.make(3), completed: CycleCount.make(3) }),
    ],
  }).recordBlock(loop, EventId.make("blocked-ci-fix")),
  ...completion("cycle-budget:replayed", {
    severity: "information",
    title: "Cycle budget exhausted on approval/project#367",
    message: "3 completed rounds. start-dev: 3 runs",
  }),
});

it("reports the CI fixes that a cycle budget reset replayed in a toast", async () => {
  await replaceNeeds([replayNeed]);
  await commands.cycleResetResponse('{"replayedCiFixEventIds":["blocked-ci-fix"]}');
  const row = needs.getByRole("listitem").filter({ hasText: replayNeed.itemLabel });
  await row.getByRole("button", { name: "Reset cycle budget" }).click();
  await expect.element(page.getByText("Replayed 1 CI fix", { exact: true })).toBeVisible();
});

it.each([
  { width: 1280, running: 0 },
  { width: 390, running: 2 },
])(
  "exposes the full unconfigured-worker diagnostic in Overview and the tray at $width px with $running running attempts",
  async ({ width, running }) => {
    await page.viewport(width, 844);
    const worker = WorkerName.make("usine-worker-2");
    const diagnostic =
      running > 0
        ? "usine-worker-2 is not in Instance > Workers. 2 attempts still running on it. Discard the leftovers after they end."
        : "usine-worker-2 is not in Instance > Workers. Startup does not reconcile the 3 recorded attempts on it. Add the worker back and restart usine up, or discard the leftovers.";
    const completed = completion("unconfigured-worker:usine-worker-2", {
      title: "Worker not configured",
      message: diagnostic,
    });
    await replaceNeeds([
      UnconfiguredWorkerNeed.make({
        id: "unconfigured-worker:usine-worker-2",
        worker,
        attempts: 3,
        running,
        ...completed,
        can: {
          ...completed.can,
          discardLeftovers:
            running === 0
              ? allowed
              : refused(
                  Message.make({
                    code: MessageCode.make("usine.worker_attempts_running"),
                    data: {},
                    message: "Attempts still run on worker usine-worker-2.",
                  }),
                ),
        },
      }),
    ]);
    for (const surface of [needs, tray()]) {
      if (surface !== needs) await bell(1).click();
      const row = surface.getByRole("listitem").filter({ hasText: worker });
      const actions = row.getByRole("button", { name: /^Actions for/ });
      await expect.element(actions).toBeVisible();
      if (width === 1280) {
        actions.element().focus();
        await userEvent.keyboard("{Enter}");
        await expect
          .element(page.getByRole("menuitem", { name: "Details", exact: true }))
          .toHaveFocus();
        await userEvent.keyboard("{Enter}");
      } else {
        await actions.click();
        await page.getByRole("menuitem", { name: "Details", exact: true }).click();
      }
      const details = page.getByRole("dialog", { name: "Worker not configured", exact: true });
      const description = details.getByText(diagnostic, { exact: true });
      await expect.element(description).toBeVisible();
      await expect.poll(() => details.element().getAnimations().length).toBe(0);
      const text = description.element();
      expect(text.scrollWidth).toBeLessThanOrEqual(text.clientWidth);
      expect(text.scrollHeight).toBeLessThanOrEqual(text.clientHeight);
      const range = document.createRange();
      range.selectNodeContents(text);
      const bounds = details.element().getBoundingClientRect();
      for (const line of range.getClientRects()) {
        expect(line.left).toBeGreaterThanOrEqual(bounds.left);
        expect(line.right).toBeLessThanOrEqual(bounds.right);
        expect(line.top).toBeGreaterThanOrEqual(bounds.top);
        expect(line.bottom).toBeLessThanOrEqual(bounds.bottom);
      }
      expect(bounds.left).toBeGreaterThanOrEqual(0);
      expect(bounds.right).toBeLessThanOrEqual(width);
      if (running === 0) {
        await page.screenshot({
          path: `../../../../../.impeccable/review/unconfigured-worker-${surface === needs ? "overview" : "tray"}-${width}.png`,
        });
      }
      if (width === 1280) await userEvent.keyboard("{Escape}");
      else await details.getByRole("button", { name: "Close", exact: true }).click();
      await expect.element(details).not.toBeInTheDocument();
      await expect.element(actions).toHaveFocus();
      const discard = row.getByRole("button", { name: "Discard leftovers", exact: true });
      if (running === 0) await expect.element(discard).toBeEnabled();
      else await expect.element(discard).not.toBeInTheDocument();
    }
  },
);

it("opens with Enter and Space, tabs through row actions, and returns focus to the bell on Escape", async () => {
  await expect.element(bell(2)).toBeVisible();
  await expect.element(bell(2).getByText("2", { exact: true })).toBeVisible();
  bell(2).element().focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(tray()).toBeVisible();
  await expect.element(tray().getByRole("region", { name: "Approval needed (2)" })).toBeVisible();
  await expect.element(tray().getByRole("link", { name: /#367/ })).toHaveFocus();
  await userEvent.tab();
  await expect
    .element(tray().getByRole("button", { name: "Approve", exact: true }).first())
    .toHaveFocus();
  await userEvent.tab();
  const actions = tray().getByRole("button", { name: "Actions for Keep Needs attention current" });
  await expect.element(actions).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await expect
    .element(page.getByRole("menuitem", { name: "Cancel run", exact: true }))
    .toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(actions).toHaveFocus();
  await userEvent.keyboard("{Escape}");
  await expect.element(tray()).not.toBeInTheDocument();
  await expect.element(bell(2)).toHaveFocus();
  await userEvent.keyboard(" ");
  await expect.element(tray()).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(bell(2)).toHaveFocus();
});

it("approves in the dropdown and updates both counts before the slow refresh", async () => {
  await bell(2).click();
  const row = tray().getByRole("listitem").filter({ hasText: "#367" });
  await row.getByRole("button", { name: "Approve", exact: true }).click();
  await expect.element(row.getByRole("button", { name: "Approving…" })).toBeDisabled();
  await commands.answerApproval(200, '{"ok":true}');
  await expect.element(row, { timeout: 2_000 }).not.toBeInTheDocument();
  await expect.element(bell(1)).toBeVisible();
  await expect
    .poll(
      () =>
        page.getByRole("link", { name: "Overview", exact: true }).first().element().closest("li")
          ?.textContent,
    )
    .toContain("1 need attention");
  await expect.element(tray().getByRole("region", { name: "Approval needed (1)" })).toBeVisible();
  await expect
    .poll(() => queryClient.getQueryState(overviewQuery().queryKey)?.fetchStatus, {
      timeout: 10_000,
    })
    .toBe("idle");
});

it("confirms cancellation from the row menu and disables cancellation during approval", async () => {
  await bell(2).click();
  const row = tray().getByRole("listitem").filter({ hasText: "#367" });
  const actions = row.getByRole("button", { name: /^Actions for/ });
  await actions.click();
  await page.getByRole("menuitem", { name: "Cancel run", exact: true }).click();
  const confirmation = page.getByRole("alertdialog");
  await expect.element(confirmation).toBeVisible();
  await confirmation.getByRole("button", { name: "Keep running" }).click();
  await row.getByRole("button", { name: "Approve", exact: true }).click();
  await actions.click();
  await expect
    .element(page.getByRole("menuitem", { name: "Cancel run", exact: true }))
    .toBeDisabled();
  await userEvent.keyboard("{Escape}");
  await commands.answerApproval(200, '{"ok":true}');
  await expect.element(row, { timeout: 2_000 }).not.toBeInTheDocument();
  await expect
    .poll(() => queryClient.getQueryState(overviewQuery().queryKey)?.fetchStatus, {
      timeout: 10_000,
    })
    .toBe("idle");
});

it("updates the open tray to an empty line and removes the bell badge", async () => {
  await bell(2).click();
  await replaceNeeds([]);
  await expect.element(bell(0)).toBeVisible();
  await expect.element(bell(0).getByText("0", { exact: true })).not.toBeInTheDocument();
  await expect.element(tray().getByText("Nothing needs attention", { exact: true })).toBeVisible();
  await tray().getByRole("link", { name: "View all on Overview" }).click();
  await expect.element(tray()).not.toBeInTheDocument();
  await expect.element(needs.getByText("Nothing needs attention", { exact: true })).toBeVisible();
});

const eightNeeds = [
  approval,
  unrelated,
  ...[
    "Show worker capacity",
    "Keep the run outcome visible after another attempt has started",
    "Retry a failed preflight",
    "Update loop settings",
    "Fix repository polling",
  ].map((title, index) => approvalOf(RunId.make(`approval-${index}`), 368 + index, title)),
  WorkerPreflightNeed.make({
    id: "preflight-remote",
    worker: WorkerName.make("remote"),
    message: "SSH connection refused",
    ...completion("preflight-remote", {
      title: "remote: preflight failed",
      message:
        "SSH connection refused This worker takes no new attempts while preflight retries automatically.",
    }),
  }),
];

it("groups eight needs in a scrolling dropdown and a full-width phone sheet", async () => {
  document.documentElement.classList.add("dark");
  await replaceNeeds(
    eightNeeds,
    eightNeeds.flatMap((need) =>
      need._tag === "ApprovalNeed" ? [RunView.make({ ...waiting, id: need.runId })] : [],
    ),
  );
  await page.getByRole("link", { name: "Board", exact: true }).click();
  await expect.element(bell(8)).toBeVisible();
  await expect.poll(() => [...document.images].every((image) => image.complete)).toBe(true);
  await page.screenshot({
    path: `../../../../../.impeccable/review/notification-closed-dark.png`,
  });
  await bell(8).click();
  await expect.element(tray().getByRole("region", { name: "Approval needed (7)" })).toBeVisible();
  expect(tray().getByRole("listitem").all()).toHaveLength(8);
  await expect.element(tray().getByText(/ago/, { exact: false }).first()).toBeVisible();
  const popup = tray().element();
  await expect.poll(() => popup.getBoundingClientRect().width).toBe(400);
  expect(popup.getBoundingClientRect().height).toBeLessThanOrEqual(560);
  const scroll = tray().getByRole("region", { name: "Approval needed (7)" }).element()
    .parentElement?.parentElement;
  expect(scroll?.scrollHeight).toBeGreaterThan(scroll?.clientHeight ?? Infinity);
  const visibleRows = () => {
    const bounds = tray()
      .getByRole("region", { name: "Approval needed (7)" })
      .element()
      .parentElement?.parentElement?.getBoundingClientRect();
    return tray()
      .getByRole("listitem")
      .elements()
      .filter((row) => {
        const rect = row.getBoundingClientRect();
        return bounds !== undefined && rect.top >= bounds.top && rect.bottom <= bounds.bottom;
      }).length;
  };
  await expect.poll(visibleRows).toBeGreaterThanOrEqual(7);
  expect(
    tray()
      .getByRole("listitem")
      .elements()
      .every((row) => Math.round(row.getBoundingClientRect().height) <= 57),
  ).toBe(true);
  await page.screenshot({
    path: `../../../../../.impeccable/review/notification-open-dark.png`,
  });
  await userEvent.keyboard("{Escape}");
  await page.viewport(390, 844);
  await bell(8).click();
  await expect.element(tray()).toBeVisible();
  await expect.poll(() => tray().element().getBoundingClientRect().width).toBe(390);
  expect(tray().element().getBoundingClientRect().height).toBeLessThanOrEqual(591);
  expect(document.documentElement.scrollWidth).toBe(390);
  await expect.poll(visibleRows).toBeGreaterThanOrEqual(7);
  expect(
    tray()
      .getByRole("listitem")
      .elements()
      .every((row) => Math.round(row.getBoundingClientRect().height) <= 57),
  ).toBe(true);
  await page.screenshot({
    path: `../../../../../.impeccable/review/notification-phone-dark.png`,
  });
  await userEvent.keyboard("{Escape}");
  await expect.element(tray()).not.toBeInTheDocument();
  await expect.element(bell(8)).toHaveFocus();
});

it.each([1280, 390])(
  "closes the tray on navigation and keeps it closed on return at %ipx",
  async (width) => {
    await page.viewport(width, 844);
    const rootRoute = createRootRoute({ component: () => <NotificationTray needs={[]} /> });
    const indexRoute = createRoute({ getParentRoute: () => rootRoute, path: "/" });
    const otherRoute = createRoute({ getParentRoute: () => rootRoute, path: "/other" });
    const router = createRouter({
      routeTree: rootRoute.addChildren([indexRoute, otherRoute]),
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    await router.load();
    flushSync(() => root.render(<RouterProvider router={router} />));
    await bell(0).click();
    await expect.element(tray()).toBeVisible();
    await router.navigate({ href: "/other" });
    await expect.element(tray()).not.toBeInTheDocument();
    await router.navigate({ to: "/" });
    await expect.element(bell(0)).toBeVisible();
    await expect.element(tray()).not.toBeInTheDocument();
  },
);
