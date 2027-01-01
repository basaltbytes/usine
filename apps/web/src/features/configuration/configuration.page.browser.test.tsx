// @module-tag timing
import { seedViews } from "~/features/projects/views-fixture";
import { adminAccess, adminSession } from "~/lib/testing/access";
import { capabilitiesQuery } from "~/lib/configuration/capabilities";
import { capabilitiesFixture } from "~/lib/configuration/fixture";
import { AccessContext, sessionQuery } from "~/lib/permissions";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { DeskView, RunningAttemptView } from "@usine/api/desk";
import { ReadyOverview } from "@usine/api/overview";
import { AttemptSummaryView, RunSummaryView } from "@usine/api/run";
import { AgentName } from "@usine/core/agent";
import { WorkerName } from "@usine/core/worker";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { page } from "vitest/browser";
import { configurationQuery } from "~/lib/configuration/queries";
import { dayTimeLabel } from "~/lib/strings";
import { routeTree } from "~/route-tree.gen";
import { configurationFixture } from "~/lib/configuration/fixture";
import { statisticsFixture } from "~/lib/desk/fixture";
import { statisticsQuery } from "~/lib/statistics/queries";
import { runningFixture } from "~/lib/runs/running-fixture";
import { deskQuery } from "~/lib/desk/queries";
import { overviewQuery } from "~/lib/overview";
import { workersQuery } from "./queries";
import "~/index.css";

let host: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  queryClient = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity, retry: false } },
  });
  queryClient.setQueryData(capabilitiesQuery().queryKey, capabilitiesFixture());
  seedViews(
    queryClient,
    ReadyOverview.make({ projects: [], loops: [], needsYou: [], webPages: "all" }),
  );
  queryClient.setQueryData(configurationQuery().queryKey, configurationFixture());
  queryClient.setQueryData(workersQuery().queryKey, configurationFixture());
});

afterEach(() => {
  flushSync(() => root.unmount());
  queryClient.clear();
  host.remove();
});

const mount = async (path: string, width: number) => {
  await page.viewport(width, 900);
  queryClient.setQueryData(sessionQuery().queryKey, adminSession);
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [path] }),
    context: { queryClient },
  });

  await router.load();
  // A tree rendered at the previous width keeps its sidebar mode until the media query's change
  // event arrives, which can be after the assertions on a busy machine.
  flushSync(() => root.render(null));
  flushSync(() =>
    root.render(
      <AccessContext.Provider value={adminAccess}>
        <QueryClientProvider client={queryClient}>
          <RouterProvider router={router} />
        </QueryClientProvider>
      </AccessContext.Provider>,
    ),
  );
  await expect.element(page.getByRole("table").last()).toBeVisible();
  return router;
};

const table = () => page.getByRole("table").last().element();

const visible = <T extends Element>(elements: Iterable<T>) =>
  [...elements].filter((element) => element.checkVisibility());

const headers = () => visible(table().querySelectorAll("th")).map((cell) => cell.textContent);

/** Returns the visible cells of the row whose first cell starts with `name`. */
const cells = (name: string) => {
  const row = [...table().querySelectorAll("tbody tr")].find((candidate) =>
    candidate.querySelector("td")?.textContent.startsWith(name),
  );
  if (row === undefined) throw new Error(`No row for ${name}`);
  return visible(row.querySelectorAll<HTMLTableCellElement>("td"));
};

/** Returns the number of lines the element with exactly `text` takes. */
const lines = (text: string) => {
  const element = page.getByText(text, { exact: true }).element();
  const lineHeight = Number.parseFloat(getComputedStyle(element).lineHeight);
  return Math.round(element.getBoundingClientRect().height / lineHeight);
};

const fitsWithoutScrolling = (element: Element = table()) => {
  const container = element.parentElement;
  expect(container?.scrollWidth).toBeLessThanOrEqual(container?.clientWidth ?? 0);
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth + 1);
};

it("keeps each worker's slot cells on one line, at every width, without scrolling sideways", async () => {
  for (const width of [390, 768, 1024, 1280]) {
    await mount("/configuration/workers", width);
    const column = headers().indexOf("Slots in use");
    const slotLines = ["local", "eu-1", "eu-2", "hz-pool", "boat-pool"].map((worker) => {
      const slots = cells(worker)[column]?.querySelectorAll("[aria-hidden=true] > span") ?? [];
      return new Set([...slots].map((slot) => slot.getBoundingClientRect().top)).size;
    });
    expect(slotLines, `at ${width}px`).toEqual([1, 1, 1, 1, 1]);
    fitsWithoutScrolling();
  }
});

it("folds a preflight check's time and message into its row on a narrow table, without scrolling sideways", async () => {
  for (const width of [390, 1280]) {
    await mount("/configuration/workers/local", width);
    await expect.poll(headers, { message: `at ${width}px` }).toEqual(["Check", "Result"]);
    const [check, result] = cells("Claude Code");
    expect(check?.innerText).toContain("Claude Code needs a subscription login.");
    expect(result?.innerText).toContain(dayTimeLabel("2026-10-20T09:15:00.000Z"));
    expect(lines("Machine, Git, memory, gateway, and credentials")).toBeLessThanOrEqual(2);
    fitsWithoutScrolling();
  }
});

it("keeps a provisioned worker's Machines table within the main column beside the facts rail", async () => {
  await mount("/configuration/workers/hz-pool", 1024);
  const machines = page.getByRole("table").first().element();
  expect(visible(machines.querySelectorAll("th")).map((cell) => cell.textContent)).toEqual([
    "Machine",
    "State",
    "Attempts",
    "Age",
    "For",
  ]);
  fitsWithoutScrolling(machines);
});

it("compares the models of an agent by merged task and marks the configured model", async () => {
  queryClient.setQueryData(statisticsQuery("30d").queryKey, statisticsFixture(Date.now(), "30d"));
  await mount("/configuration/agents/developer", 1280);
  const models = page.getByRole("region", { name: "Models" });
  await expect
    .element(
      models.getByText(
        "gpt-5.6-sol passed the first review most often: 71% of 7 tasks, against 40% of 5 tasks for claude-opus-5-5",
      ),
    )
    .toBeVisible();
  await expect.element(models.getByText("Configured", { exact: true })).toBeVisible();
  // The chart's table names each model's harness by its label.
  await expect
    .element(models.getByRole("rowheader", { name: "gpt-5.6-sol (Codex)", exact: true }))
    .toBeInTheDocument();
  expect(
    models
      .getByRole("listitem")
      .filter({ hasText: "Configured" })
      .elements()
      .map(({ textContent }) => textContent.startsWith("gpt-5.6-sol")),
  ).toEqual([true]);
  await expect
    .element(models.getByText("5 tasks merged, 1 mixed with another model", { exact: true }))
    .toBeVisible();
  await expect
    .element(
      models.getByText(
        "Median per task: 910K tokens from 4 tasks, and 5 h from first attempt to merge",
        { exact: true },
      ),
    )
    .toBeVisible();
  // The reviewer's model is not one of the developer's.
  expect(models.getByText("claude-opus-4-1").elements()).toEqual([]);
  fitsWithoutScrolling(models.element());
});

it("lists the attempts that run on a worker, each opening its run, and none on an idle worker", async () => {
  const { overview, desk } = runningFixture();
  queryClient.setQueryData(overviewQuery().queryKey, overview);
  // Another worker runs the second attempt, with an agent that isn't its run's.
  const running = desk.running.map((entry) => {
    if (entry.run.id !== "run-2041") return entry;
    const attempt = AttemptSummaryView.make({
      ...entry.attempt,
      worker: WorkerName.make("hz-pool"),
      agent: AgentName.make("fixer"),
    });
    const run = RunSummaryView.make({ ...entry.run, attempts: [attempt] });
    return RunningAttemptView.make({ ...entry, run, attempt });
  });
  queryClient.setQueryData(deskQuery().queryKey, DeskView.make({ ...desk, running }));
  const attempts = page.getByRole("region", { name: "Attempts on this worker", exact: true });
  const links = () =>
    attempts
      .getByRole("link")
      .elements()
      .map((link) => link.getAttribute("href"));
  await mount("/configuration/workers/local", 1280);
  await expect.element(attempts).not.toBeInTheDocument();
  await mount("/configuration/workers/hz-pool", 1280);
  await expect.element(attempts).toBeVisible();
  expect(links()).toEqual(["/projects/usine/runs/run-2041"]);
  // The attempt started a minute after its run opened.
  await expect.element(attempts.getByRole("row").last()).toMatchTextContent(/fixer22m$/u);
  for (const width of [390, 1280]) {
    const router = await mount("/configuration/workers/boat-pool", width);
    await expect.element(attempts).toBeVisible();
    // A run on an item is named by the item, and a scheduled run by its ID.
    expect(links()).toEqual([
      "/projects/usine/runs/run-2016",
      "/projects/usine/runs/run-audit",
      "/projects/website/runs/run-90",
    ]);
    await expect.element(attempts.getByRole("link", { name: /Run run-audi/u })).toBeVisible();
    fitsWithoutScrolling(attempts.getByRole("table").element());
    // The running mark stays level with the item's title, also when the link is a taller touch target.
    const middle = (element: Element | null | undefined) => {
      const { top, height } = element?.getBoundingClientRect() ?? new DOMRect(0, Number.NaN);
      return top + height / 2;
    };
    const link = attempts.getByRole("link").first().element();
    expect(
      Math.abs(middle(link.previousElementSibling) - middle(link.firstElementChild)),
    ).toBeLessThanOrEqual(2);
    // A click on the rest of the row follows the link, with the keys that open it in another tab.
    const elsewhere: Array<string | null> = [];
    const keepTab = (event: MouseEvent) => {
      if (!(event.target instanceof HTMLAnchorElement) || event.defaultPrevented) return;
      event.preventDefault();
      if (event.ctrlKey) elsewhere.push(event.target.getAttribute("href"));
    };
    host.addEventListener("click", keepTab);
    const agent = attempts.getByRole("row").nth(1).getByRole("cell", { name: "developer" });
    await agent.click({ modifiers: ["Control"] });
    host.removeEventListener("click", keepTab);
    expect(elsewhere).toEqual(["/projects/usine/runs/run-2016"]);
    expect(router.state.location.pathname).toBe("/configuration/workers/boat-pool");
    await agent.click();
    await expect.poll(() => router.state.location.pathname).toBe("/projects/usine/runs/run-2016");
  }
});
