// @module-tag timing
import { rawItemRef } from "@usine/core/item";
import { adminAccess, adminSession } from "~/lib/testing/access";
import { runCan } from "~/lib/testing/run-can";
import { cardRuns } from "~/lib/testing/card";
import { AttemptTask } from "@usine/core/attempt";
import { AttemptView, RunView } from "@usine/api/run";
import { AccessContext, sessionQuery } from "~/lib/permissions";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { RunId } from "@usine/core/run";
import { WorkerName } from "@usine/core/worker";
import { BoardTaskView, BoardView, WritableBoardLaneView, boardTaskRuns } from "@usine/api/board";
import { FactoryOverview, ProjectView, ReadyOverview } from "@usine/api/overview";
import { MachineQuotaWait } from "@usine/api/workers";
import { RunDetailView, RunSummaryView } from "@usine/api/run";
import { StatisticsView, RunStatisticsView } from "@usine/api/statistics";
import { WorkerQuotaNeed } from "@usine/api/needs";
import { Schema } from "effect";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { commands, page, userEvent } from "vitest/browser";
import { boardOverview } from "~/lib/projects/fixture";
import { emptyDeskJson } from "~/lib/desk/browser-fixture";
import { emptyStatisticsFixture, emptyRunStatisticsFixture } from "~/lib/desk/fixture";
import { completion } from "~/lib/needs-you/fixture";
import { routeTree } from "~/route-tree.gen";
import "~/index.css";
import { runState } from "~/lib/testing/run-state";

const fixture = () => {
  const [project] = boardOverview().projects;
  const lane = project?.board.lanes.find(
    (candidate) => candidate._tag === "WritableBoardLane" && candidate.name === "Ready",
  );
  const template = lane?.items[0];
  const previousRun = template === undefined ? undefined : boardTaskRuns(template)[0];
  if (
    project === undefined ||
    lane?._tag !== "WritableBoardLane" ||
    template === undefined ||
    previousRun === undefined
  )
    throw new Error("Missing ready board fixture");
  const message =
    "Hetzner refused machine creation: status 403 resource_limit_exceeded: shared core limit exceeded.";
  const need = WorkerQuotaNeed.make({
    id: "worker-quota:hetzner-pool",
    worker: WorkerName.make("hetzner-pool"),
    message,
    ...completion("worker-quota:hetzner-pool", {
      severity: "warning",
      title: "hetzner-pool: cloud quota reached",
      message: `${message} Request a limit increase in the provider console, choose a smaller server_type (size on Boat), or free capacity. Machine creation retries automatically.`,
    }),
  });
  const run = RunSummaryView.make({
    ...previousRun,
    id: RunId.make("approval-run"),
    state: runState("Running"),
    machineWait: MachineQuotaWait.make({ worker: need.worker, message: need.message }),
    can: runCan({ approve: false }, previousRun.can),
  });
  const card = BoardTaskView.make({
    ...template,
    ...cardRuns([run], run),
    run,
    needsYou: false,
  });
  const overview = ReadyOverview.make({
    webPages: "all",
    projects: [
      ProjectView.make({
        ...project,
        runs: [run],
        board: BoardView.make({
          lanes: [WritableBoardLaneView.make({ ...lane, items: [card] })],
          failures: [],
        }),
      }),
    ],
    loops: [],
    needsYou: [need],
  });
  const detail = RunDetailView.make({
    run: RunView.make({
      item: rawItemRef(run.itemKey),
      ...run,
      task: "Implement the issue.",
      resultMessage: null,
      attempts: run.attempts.map((attempt) =>
        AttemptView.make({ ...attempt, task: AttemptTask.make("Implement the issue.") }),
      ),
    }),
    agentDefinitionChanged: false,
    eventDedupKey: "quota-capture",
    eventPayload: {},
    transcript: [],
    sessionState: [],
    earlierTranscript: [],
  });
  return { overview, detail, need };
};

it.each([390])(
  "makes quota recovery readable without a pointer and shows the same refusal on the board and run page at %i pixels",
  async (width) => {
    await page.viewport(width, 900);
    await commands.reducedMotion(true);
    const { overview, detail, need } = fixture();
    const overviewJson = JSON.stringify(Schema.encodeSync(FactoryOverview)(overview));
    const detailJson = JSON.stringify(Schema.encodeSync(RunDetailView)(detail));
    await commands.approvalResponses(overviewJson, overviewJson, detailJson, detailJson);
    const statistics = (window: "7d" | "30d" | "all") =>
      JSON.stringify(Schema.encodeSync(StatisticsView)(emptyStatisticsFixture(Date.now(), window)));
    const runStatistics = (window: "7d" | "30d" | "all") =>
      JSON.stringify(
        Schema.encodeSync(RunStatisticsView)(emptyRunStatisticsFixture(Date.now(), window)),
      );
    await commands.statisticsResponses(
      overviewJson,
      emptyDeskJson,
      { "7d": statistics("7d"), "30d": statistics("30d"), all: statistics("all") },
      { "7d": runStatistics("7d"), "30d": runStatistics("30d"), all: runStatistics("all") },
    );
    await commands.githubChangesResponse('{"attempts":[]}');
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(sessionQuery().queryKey, adminSession);
    const router = createRouter({
      routeTree,
      context: { queryClient: client },
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const device = width === 390 ? "phone" : "desktop";
    try {
      await router.load();
      flushSync(() =>
        root.render(
          <AccessContext.Provider value={adminAccess}>
            <QueryClientProvider client={client}>
              <RouterProvider router={router} />
            </QueryClientProvider>
          </AccessContext.Provider>,
        ),
      );
      for (const theme of ["dark", "light"]) {
        document.documentElement.classList.toggle("dark", theme === "dark");
        await router.navigate({ to: "/" });
        const needs = page.getByRole("region", { name: "Needs attention", exact: true });
        const actions = needs.getByRole("button", { name: /^Actions for hetzner-pool/ });
        await expect.element(actions).toBeVisible();
        await commands.configurationEditorScreenshot(`638-attention-${device}-${theme}`);
        await actions.click();
        await page.getByRole("menuitem", { name: "Details", exact: true }).click();
        const dialog = page.getByRole("dialog", {
          name: need.notice.title,
          exact: true,
        });
        const description = dialog.getByText(need.notice.message, {
          exact: true,
        });
        await expect.element(description).toBeVisible();
        const text = description.element();
        expect(text.scrollWidth).toBeLessThanOrEqual(text.clientWidth);
        expect(text.scrollHeight).toBeLessThanOrEqual(text.clientHeight);
        const range = document.createRange();
        range.selectNodeContents(text);
        const bounds = dialog.element().getBoundingClientRect();
        for (const line of range.getClientRects()) {
          expect(line.left).toBeGreaterThanOrEqual(bounds.left);
          expect(line.right).toBeLessThanOrEqual(bounds.right);
          expect(line.bottom).toBeLessThanOrEqual(bounds.bottom);
        }
        await commands.configurationEditorScreenshot(`638-recovery-${device}-${theme}`);
        await userEvent.keyboard("{Escape}");
        await expect.element(dialog).not.toBeInTheDocument();
        await expect.element(actions).toHaveFocus();
        await router.navigate({ to: "/projects/$project", params: { project: "board-test-repo" } });
        const wait = page.getByText(`Waiting for ${need.worker}: ${need.message}`, { exact: true });
        await expect.element(wait).toBeVisible();
        expect(wait.element().scrollWidth).toBeLessThanOrEqual(wait.element().clientWidth);
        await commands.configurationEditorScreenshot(`638-board-${device}-${theme}`);
        await router.navigate({
          to: "/projects/$project/runs/$run",
          params: { project: "board-test-repo", run: detail.run.id },
        });
        // The header says Queued; the card of the state says what the run waits for.
        page.getByRole("button", { name: "Queued", exact: true }).element().focus();
        await expect.element(wait).toBeVisible();
        expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
        await commands.configurationEditorScreenshot(`638-run-${device}-${theme}`);
        await page.getByRole("button", { name: "Needs attention (1)", exact: true }).click();
        const tray = page.getByRole("dialog", { name: "Needs attention 1", exact: true });
        await tray.getByRole("button", { name: /^Actions for hetzner-pool/ }).click();
        await page.getByRole("menuitem", { name: "Details", exact: true }).click();
        await expect.element(description).toBeVisible();
        await userEvent.keyboard("{Escape}");
        await expect.element(dialog).not.toBeInTheDocument();
        await userEvent.keyboard("{Escape}");
        await expect.element(tray).not.toBeInTheDocument();
      }
    } finally {
      flushSync(() => root.unmount());
      client.clear();
      host.remove();
      document.documentElement.classList.remove("dark");
      await commands.reducedMotion(false);
    }
  },
);
