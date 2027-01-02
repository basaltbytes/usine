// @module-tag timing
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RunningAttemptView } from "@usine/api/desk";
import { ApprovalNeed, RunFailureNeed } from "@usine/api/needs";
import { AttemptSummaryView, RunSummaryView } from "@usine/api/run";
import { AttemptId } from "@usine/core/attempt";
import { ItemRef } from "@usine/core/item";
import { LoopName } from "@usine/core/loop";
import { PluginName, StreamName } from "@usine/core/plugin";
import { RunId } from "@usine/core/run";
import { Option } from "effect";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { assert, expect, it } from "vitest";
import { page } from "vitest/browser";
import { RunningCards } from "~/components/runs/running/card";
import { RunningRows } from "~/components/runs/running/rows";
import { RunningNow } from "~/features/overview/components/running-now";
import { capabilitiesQuery } from "~/lib/configuration/capabilities";
import { capabilitiesFixture } from "~/lib/configuration/fixture";
import { sentryApprovalOf, sentryItem } from "~/lib/needs-you/approval";
import { overviewQuery } from "~/lib/overview";
import { runningGroups } from "~/lib/runs/running";
import { runningFixture } from "~/lib/runs/running-fixture";
import { WithRouter } from "~/lib/testing/memory-router";
import "~/index.css";

// Catches two runs of one loop on Sentry issues that a list of running work names only by their
// loop, a row that opens the Sentry issue instead of the run, and a pull request that one list names
// by its issue and the other by its own number, because the desk doesn't have its link.
it("names a run on a plugin's item by the item, in the sidebar and in Overview", async () => {
  await page.viewport(1280, 420);
  const now = Date.now();
  const { overview, needs, desk } = runningFixture(now);
  const scheduled = desk.running.find(({ item }) => item === null);
  const reviewed = desk.running.find(({ item }) => item?.kind === "pr");
  const failure = needs.find((need) => need._tag === "RunFailureNeed");
  assert(scheduled !== undefined && reviewed !== undefined && failure !== undefined);
  assert(reviewed.item !== null);
  const triage = LoopName.make("usine/triage");
  const triageOf = (id: string, number: number, label: string) => {
    const source = sentryItem(number, label);
    const attempt = AttemptSummaryView.make({
      ...scheduled.attempt,
      id: AttemptId.make(`${id}-1`),
    });
    return RunningAttemptView.make({
      ...scheduled,
      run: RunSummaryView.make({
        ...scheduled.run,
        id: RunId.make(id),
        itemKey: source.key,
        loop: triage,
        attempts: [attempt],
      }),
      attempt,
      source,
    });
  };
  const conflict = "CORE-M Error: write conflict";
  const timeout = "CORE-N Error: request timed out";
  const waiting = "CORE-P Error: the upload has no file";
  const failed = "CORE-Q Error: the token expired";
  const withoutLink = RunningAttemptView.make({
    ...reviewed,
    item: null,
    source: ItemRef.make({
      key: reviewed.item.itemKey,
      source: PluginName.make("github"),
      stream: StreamName.make("github.pr"),
      label: "basaltbytes/usine#2035",
      url: Option.some(new URL(reviewed.item.url)),
    }),
  });
  const running = [
    triageOf("triage-1", 79, conflict),
    triageOf("triage-2", 80, timeout),
    ...desk.running.map((entry) => (entry === reviewed ? withoutLink : entry)),
  ];
  const groups = runningGroups(
    overview,
    [
      ApprovalNeed.make({
        ...sentryApprovalOf(RunId.make("triage-3"), 81, waiting),
        repository: scheduled.run.repository,
        loop: triage,
      }),
      RunFailureNeed.make({
        ...failure,
        runId: RunId.make("triage-4"),
        loop: triage,
        source: sentryItem(82, failed),
      }),
    ],
    running,
  );
  const client = new QueryClient();
  client.setQueryData(overviewQuery().queryKey, overview);
  client.setQueryData(capabilitiesQuery().queryKey, capabilitiesFixture());
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  flushSync(() =>
    root.render(
      <QueryClientProvider client={client}>
        <WithRouter>
          <div className="flex gap-8 p-4 text-sm">
            <nav aria-label="Sidebar" className="w-66 shrink-0 px-2">
              <RunningCards>
                <ul>
                  <RunningRows rows={groups.flatMap(({ rows }) => rows)} openRun={undefined} />
                </ul>
              </RunningCards>
            </nav>
            <main className="min-w-0 flex-1">
              <RunningNow running={running} workers={desk.workers} now={now} />
            </main>
          </div>
        </WithRouter>
      </QueryClientProvider>,
    ),
  );
  try {
    const sidebar = page.getByRole("navigation", { name: "Sidebar" });
    const table = page.getByRole("table");
    for (const [name, run] of [
      [conflict, "triage-1"],
      [timeout, "triage-2"],
    ] as const)
      for (const list of [sidebar, table]) {
        const row = list.getByRole("link", { name, exact: true });
        await expect.element(row).toBeVisible();
        await expect.element(row.getByText(name, { exact: true })).toBeVisible();
        await expect.element(row).toHaveAttribute("href", `/projects/usine/runs/${run}`);
      }
    for (const [name, run, word] of [
      [waiting, "triage-3", "Approval"],
      [failed, "triage-4", "Failed"],
    ] as const) {
      const row = sidebar.getByRole("link", { name, exact: true });
      await expect.element(row.getByText(name, { exact: true })).toBeVisible();
      await expect.element(row).toHaveAttribute("href", `/projects/usine/runs/${run}`);
      await expect.element(row).toHaveAccessibleDescription(word);
    }
    // Both lists name the pull request by the issue of its task.
    for (const list of [sidebar, table]) {
      const row = list.getByRole("link", { name: /Run again replaces another run/u });
      await expect.element(row).toMatchTextContent("#2016");
      await expect.element(row).not.toMatchTextContent("#2035");
      await expect.element(row).toHaveAttribute("href", "/projects/usine/runs/run-2016");
    }
    // A schedule run keeps its name in both lists.
    await expect
      .element(sidebar.getByRole("link", { name: "nightly-audit", exact: true }))
      .toBeVisible();
    await expect.element(table.getByRole("link", { name: /^Run run-audi/u })).toBeVisible();
    await page.screenshot({
      path: "../../../../../../.impeccable/review/running-plugin-items-1280.png",
    });
  } finally {
    flushSync(() => root.unmount());
    client.clear();
    host.remove();
  }
});
