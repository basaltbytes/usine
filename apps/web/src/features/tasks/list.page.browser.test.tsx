// @module-tag timing
import { seedViews } from "~/features/projects/views-fixture";
import { adminAccess, adminSession } from "~/lib/testing/access";
import { boardTaskRuns } from "@usine/api/board";
import { projectTasksQuery } from "~/lib/tasks/queries";
import { AccessContext, sessionQuery } from "~/lib/permissions";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { DeskView } from "@usine/api/desk";
import { ProjectView, ReadyOverview } from "@usine/api/overview";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { commands, page, userEvent } from "vitest/browser";
import { timestampLabel } from "~/lib/strings";
import { keyboardTooltipText, tooltipText } from "~/lib/testing/tooltip";
import { projectId } from "~/lib/overview";
import { deskQuery } from "~/lib/desk/queries";
import { routeTree } from "~/route-tree.gen";
import {
  boardOverview,
  boardOverviewDocumented,
  boardOverviewResolved,
  boardOverviewUnpriced,
  boardOverviewUntimed,
  boardStalled,
} from "~/lib/projects/fixture";
import "~/index.css";
import { ChangeNotice } from "@usine/api/changes";
import { invalidateChanges } from "~/lib/changes";
import { OpeningRow } from "~/components/opening-row";

// @ts-expect-error OpeningRow owns the hover and focus treatment of its primary link
void (<OpeningRow variant="plain">{null}</OpeningRow>);

declare module "vitest/browser" {
  interface BrowserCommands {
    taskListAvatarResponse: () => Promise<void>;
  }
}

const list = "/projects/board-test-repo/tasks";

// Task pages request their Task; this fake server returns not found, so only the URL is checked.
const missingTask = async () =>
  new Response(
    JSON.stringify({
      code: "usine.item_not_found",
      data: { repository: "board-test/repo", item: 9 },
      message: "Item board-test/repo#9 isn't on the board.",
    }),
    { status: 404, headers: { "content-type": "application/json" } },
  );

let respond: typeof globalThis.fetch = missingTask;
globalThis.fetch = (...args) => respond(...args);

const desk = (notMoving: ReturnType<typeof boardStalled>) =>
  DeskView.make({ running: [], notMoving, lastOutcomes: [], workers: [], polls: [] });

let host: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;
let router: ReturnType<typeof createRouter>;

beforeEach(async () => {
  await commands.taskListAvatarResponse();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  seedViews(queryClient, boardOverview());
  queryClient.setQueryData(deskQuery().queryKey, desk(boardStalled()));
});

afterEach(() => {
  flushSync(() => root.unmount());
  queryClient.clear();
  host.remove();
});

// The default width fits every column next to the sidebar.
const mount = async (path: string, width = 1440) => {
  await page.viewport(width, 900);
  queryClient.setQueryData(sessionQuery().queryKey, adminSession);
  router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [path] }),
    context: { queryClient },
  });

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
  await expect.element(page.getByRole("heading", { name: "Tasks", level: 1 })).toBeVisible();
  // The columns widen when Inter replaces the fallback font, which moves what a measured click hits.
  await document.fonts.ready;
};

const table = () => page.getByRole("table", { name: "board-test/repo tasks" });

it.each([404, 500])(
  "shows Project not found only for a removed task list (HTTP %s)",
  async (status) => {
    await mount(list);
    const originalFetch = respond;
    respond = async () =>
      new Response(
        JSON.stringify(
          status === 404
            ? {
                code: "usine.project_not_found",
                data: { project: "board-test-repo" },
                message: "Project board-test-repo was not found.",
              }
            : {
                code: "usine.store_failed",
                data: { store: "runtime", operation: "read project" },
                message:
                  "usine couldn't use its runtime store. Try again; the server log has the cause.",
              },
        ),
        { status, headers: { "content-type": "application/json" } },
      );
    try {
      await invalidateChanges(
        queryClient,
        ChangeNotice.make({
          revision: 1,
          reset: false,
          changes: [{ kind: "project", id: "board-test-repo" }],
        }),
      );
      if (status === 404) {
        await expect.element(page.getByText("Project not found", { exact: true })).toBeVisible();
        await expect
          .element(
            page.getByText(
              "No project has the ID board-test-repo. An instance admin creates a project with New project in the sidebar.",
              { exact: true },
            ),
          )
          .toBeVisible();
        await expect.element(table()).not.toBeInTheDocument();
      } else {
        await expect.element(table()).toBeVisible();
        await expect
          .element(page.getByText("Project not found", { exact: true }))
          .not.toBeInTheDocument();
      }
    } finally {
      respond = originalFetch;
    }
  },
);
const rowOf = (title: RegExp) => table().getByRole("row").filter({ hasText: title });
/** Returns the Task and Status cell text of each row, in table order. */
const rowTexts = () =>
  table()
    .getByRole("row")
    .elements()
    .slice(1)
    .map((row) =>
      [...row.querySelectorAll("td")].slice(0, 2).map((cell) => cell.textContent.trim()),
    );
const cellTexts = (title: RegExp) =>
  rowOf(title)
    .getByRole("cell")
    .elements()
    .map((cell) => cell.textContent);
const columns = () =>
  [...table().element().querySelectorAll("th")]
    .filter((header) => header.checkVisibility())
    .map((header) => header.textContent);
const crumbs = () => page.getByRole("navigation", { name: "breadcrumb" });
/**
 * Returns each crumb's text without the repository mark, which is hidden from assistive technology
 * and shows a letter instead once its image fails to load, as without network access.
 */
const crumbTexts = () =>
  crumbs()
    .getByRole("listitem")
    .elements()
    .map((item) => {
      const label = item.cloneNode(true);
      if (!(label instanceof Element)) throw new Error("Crumb is not an element");
      for (const hidden of label.querySelectorAll("[aria-hidden=true]")) hidden.remove();
      return label.textContent;
    });

it("lists only the tasks with runs, in flight first, with their status and last run time, runs, pull request, elapsed time, tokens, and estimated cost", async () => {
  await mount(list);
  // The task canceled a day ago, unchanged since, is not in flight.
  await expect.element(page.getByText("4 in flight, 1 done", { exact: true })).toBeVisible();
  // Totals of all listed tasks: 41, 15, 10, and 30 min of attempts, and the priced tasks' dollars.
  await expect
    .element(
      page.getByText("7 runs, 1 h 36 min elapsed, 87.3K tokens, $5.90 estimated", { exact: true }),
    )
    .toBeVisible();
  expect(columns()).toEqual([
    "Task",
    "Status",
    "Runs",
    "Pull request",
    "Elapsed time",
    "Tokens",
    "Estimated cost",
  ]);
  // Order: running, waiting for approval, then queued and stalled by Run open time, then canceled
  // and merged by last Run close time. The four tasks no Loop ran on are not listed. Each status
  // ends with the last Run's activity time unless the stall text already has a time.
  await expect.poll(rowTexts).toEqual([
    ["#9 Redesign the Board columns and cards", "Running implement · 6m ago"],
    [
      "#7 Retry salvage pushes when the Worker loses its network mid-Attempt",
      "Waiting for approval · 3m ago",
    ],
    ["#44 Pin the Node version of the release workflow", "Queued · 2m ago"],
    [
      "#28 Pin GitHub Actions to commit SHAs and add Dependabot for them",
      "Failed 1h ago: Agent failure",
    ],
    [
      "#18 Cache the label catalog per repository",
      expect.stringMatching(/^Canceled \d+h ago, unchanged since$/u),
    ],
    ["#5 Show the salvage branch on failed Attempts", "Done · 1d ago"],
  ]);

  const redesign = rowOf(/Redesign the Board columns/u);
  // Each Loop once, in first-run order, with its last Run's state, then the Run count.
  await expect.element(redesign).toMatchTextContent("plan Succeeded · implement Running2");
  await expect
    .element(redesign.getByRole("link", { name: "Pull request #31, open", exact: true }))
    .toHaveAttribute("href", "https://github.com/board-test/repo/pull/31");
  // The pull request, then the time, tokens, and dollars of a priced Run and a ChatGPT plan Run,
  // each in its own cell.
  await expect.element(redesign).toMatchTextContent(/#3141 min27\.3K\$2\.40$/u);
  await expect
    .element(rowOf(/Show the salvage branch/u))
    .toMatchTextContent(/#630 min48K\$3\.10$/u);
  // No Attempt started on the waiting task, and the canceled one reported no tokens.
  expect(cellTexts(/Retry salvage pushes/u).slice(4)).toEqual(["", "", ""]);
  expect(cellTexts(/Cache the label catalog/u).slice(4)).toEqual(["10 min", "", ""]);
  expect(rowOf(/Document the cycle budget reset/u).elements()).toHaveLength(0);
});

it("shows unpriced runs and keeps the task list open when clicking the cost breakdown", async () => {
  seedViews(queryClient, boardOverviewUnpriced());
  await mount(list);
  await expect
    .element(
      page.getByText("7 runs, 1 h 36 min elapsed, 87.5K tokens, $13.45* estimated", {
        exact: true,
      }),
    )
    .toBeVisible();
  expect(await tooltipText(page.getByText("$13.45*", { exact: true }))).toBe(
    "Some sessions have no price yet; the real figure is higher",
  );
  const redesign = rowOf(/Redesign the Board columns/u);
  await expect.element(redesign).toMatchTextContent(/#3141 min27\.5K\$9\.95\*$/u);
  const cost = redesign.getByRole("button", {
    name: "Estimated cost: at least $9.95. Show per pool",
  });
  await cost.hover();
  const pools = page.getByRole("region", { name: "Tokens per pool" });
  await expect.element(pools).toMatchTextContent("API keys1,500$0.75");
  await expect.element(pools).toMatchTextContent("Claude plan26,000at least $9.20 estimate");
  // The breakdown starts with the reason the figure is marked.
  expect(pools.element().parentElement?.textContent).toMatch(
    /^Some sessions have no price yet; the real figure is higher\.Tokens per pool/u,
  );
  // The price stays on one line beside the tokens.
  const price = pools.getByText("at least", { exact: true }).element().parentElement;
  expect(price?.getBoundingClientRect().height).toBeLessThan(24);
  await pools.getByText("at least", { exact: true }).click();
  expect(router.state.location.pathname).toBe(list);
  await cost.click();
  expect(router.state.location.pathname).toBe(list);
});

it("marks the elapsed time with an asterisk while an attempt has no recorded timing, and says why", async () => {
  seedViews(queryClient, boardOverviewUntimed());
  await mount(list);
  // The canceled task's 10 min are unknown, and every run is priced.
  await expect
    .element(
      page.getByText("7 runs, 1 h 26 min* elapsed, 87.3K tokens, $5.90 estimated", {
        exact: true,
      }),
    )
    .toBeVisible();
  const why = "Some attempts have no recorded timing; the real figure is higher";
  expect(await tooltipText(page.getByText("1 h 26 min*", { exact: true }))).toBe(why);
  const time = rowOf(/Cache the label catalog/u)
    .getByRole("cell")
    .nth(4);
  await expect.element(time).toMatchTextContent(/^0s\*$/u);
  expect(await tooltipText(time.getByText("0s*", { exact: true }))).toBe(why);
});

it("says Needs attention for a failure no stall explains, then the last run's outcome once it is resolved", async () => {
  queryClient.setQueryData(
    deskQuery().queryKey,
    desk(boardStalled().filter(({ item }) => item.number !== 28)),
  );
  await mount(list);
  await expect
    .element(page.getByText("3 in flight, 1 needs attention, 1 done", { exact: true }))
    .toBeVisible();
  const pinned = rowOf(/Pin GitHub Actions/u);
  await expect.element(pinned.getByRole("cell").nth(1)).toMatchTextContent("Needs attention");
  // It ended 80m ago, so it comes before #18, whose run was canceled a day ago.
  await expect.element(pinned).toBe(table().getByRole("row").nth(4).element());

  const resolved = boardOverviewResolved().projects[0];
  if (resolved === undefined) throw new Error("Missing project fixture");
  queryClient.setQueryData(projectTasksQuery(projectId(resolved)).queryKey, resolved);
  await expect.element(pinned.getByRole("cell").nth(1)).toMatchTextContent(/^Failed · 1h ago$/u);
  await expect.element(page.getByText("3 in flight, 1 done", { exact: true })).toBeVisible();
});

it("shows the task, item, time and loop tooltips without blocking row navigation", async () => {
  await mount(list);
  const title = "Redesign the Board columns and cards";
  const row = rowOf(/Redesign the Board columns/u);
  const link = row.getByRole("link", { name: /Redesign the Board/u });
  expect(await tooltipText(link)).toBe(title);
  expect(await keyboardTooltipText(link)).toBe(title);
  expect(await tooltipText(row.getByText("#9", { exact: true }))).toBe("Issue #9, open");
  const time = row.getByText("6m ago", { exact: true });
  expect(await tooltipText(time)).toBe(
    timestampLabel(time.element().getAttribute("datetime") ?? ""),
  );
  const loops = row.getByRole("cell").nth(2).getByText(/plan/u);
  expect(await tooltipText(loops)).toBe("plan · implement");
  await loops.click();
  await expect.poll(() => router.state.location.pathname).toBe(`${list}/9`);
});

it("keeps the task list open when following a row's pull request link", async () => {
  await mount(list);
  const row = rowOf(/Redesign the Board columns/u);
  const pullRequest = row.getByRole("link", { name: "Pull request #31, open" });
  // Cancel the external navigation after React has handled the click on the row.
  host.addEventListener("click", (event) => event.preventDefault(), { once: true });
  await pullRequest.click();
  expect(router.state.location.pathname).toBe(list);
});

it("opens the task page from anywhere on a row, under its originating item", async () => {
  await mount(list);
  // Clicking the Runs cell, which has no link of its own, also opens the task page.
  const row = rowOf(/Redesign the Board columns/u);
  const runs = row.getByRole("cell").nth(2).element().getBoundingClientRect();
  const bounds = row.element().getBoundingClientRect();
  await userEvent.click(row, {
    position: { x: runs.left - bounds.left + runs.width / 2, y: bounds.height / 2 },
  });
  await expect.poll(() => router.state.location.pathname).toBe(`${list}/9`);
  await expect.poll(crumbTexts).toEqual(["board-test/repo", "Tasks", "Issue #9"]);
  await crumbs().getByRole("link", { name: "Tasks", exact: true }).click();
  await expect.poll(() => router.state.location.pathname).toBe(list);
});

it("keeps every title on one line beside all the columns and wide figures, the long statuses wrapping instead", async () => {
  seedViews(queryClient, boardOverviewDocumented());
  await mount(list);
  expect(columns()).toHaveLength(7);
  const merged = rowOf(/@usine\/config/u);
  await expect.element(merged.getByRole("cell").nth(1)).toMatchTextContent(/^Done · 28m ago$/u);
  await expect.element(merged).toMatchTextContent(/1 h 21 min1\.3M\$12\.62\*$/u);
  // The titles differ only in the package name near the end, so each one is shown in full.
  const titles = table()
    .getByText(/Document the public API of @usine\//u)
    .elements();
  expect(titles).toHaveLength(6);
  for (const title of titles) expect(title.scrollWidth).toBeLessThanOrEqual(title.clientWidth);
  // The canceled task's stall reason wraps beyond its first 20px line, next to its full title.
  const status = rowOf(/@usine\/github/u)
    .getByRole("cell")
    .nth(1)
    .element().firstElementChild;
  expect(status?.getBoundingClientRect().height).toBeGreaterThanOrEqual(40);
  const container = table().element().parentElement;
  expect(container?.scrollWidth).toBeLessThanOrEqual(container?.clientWidth ?? 0);
});

it("keeps only the elapsed time of the figures on a phone, without scrolling sideways", async () => {
  await mount(list, 390);
  await expect.poll(columns).toEqual(["Task", "Status", "Elapsed time"]);
  await expect
    .element(
      rowOf(/Show the salvage branch/u)
        .getByRole("cell")
        .nth(1),
    )
    .toMatchTextContent(/^Done · 1d ago$/u);
  // A long status wraps instead of shrinking the title.
  const title = rowOf(/Pin GitHub Actions/u).getByRole("link", { name: /Pin GitHub Actions/u });
  expect(title.element().getBoundingClientRect().width).toBeGreaterThan(100);
  const container = table().element().parentElement;
  expect(container?.scrollWidth).toBeLessThanOrEqual(container?.clientWidth ?? 0);
});

it("updates the running count beside Overview without counting waiting or queued runs", async () => {
  const overview = boardOverview();
  seedViews(
    queryClient,
    ReadyOverview.make({
      ...overview,
      projects: overview.projects.map((project) =>
        ProjectView.make({
          ...project,
          runs: project.board.lanes.flatMap(({ items }) => items.flatMap(boardTaskRuns)),
        }),
      ),
    }),
  );
  await mount(list);
  const sidebar = page.getByRole("listitem").filter({
    has: page.getByRole("link", { name: "Overview", exact: true }),
  });
  await expect.element(sidebar.getByText("1 running", { exact: true })).toBeVisible();
  seedViews(
    queryClient,
    ReadyOverview.make({
      ...overview,
      projects: overview.projects.map((project) =>
        ProjectView.make({
          ...project,
          runs: (project.runs ?? []).filter(({ state }) => state._tag !== "Running"),
        }),
      ),
    }),
  );
  await expect.element(sidebar.getByText("0 running", { exact: true })).toBeVisible();
});
