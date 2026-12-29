// @module-tag timing
// Temporary: measures the flake gate for #2107.
import { rawItemRef } from "@usine/core/item";
import { seedViews } from "~/features/projects/views-fixture";
import { encodeOverview } from "~/lib/testing/views";
import { adminAccess, adminSession } from "~/lib/testing/access";
import { boardTaskRuns } from "@usine/api/board";
import { AttemptTask } from "@usine/core/attempt";
import { RunSummaryView, AttemptSummaryView, AttemptView, RunView } from "@usine/api/run";
import { AccessContext, sessionQuery } from "~/lib/permissions";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { DeskView } from "@usine/api/desk";
import { ReadyNavigationView, ReadyOverview, ProjectView } from "@usine/api/overview";
import { RunDetailView } from "@usine/api/run";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, assert, beforeEach, expect, it } from "vitest";
import { commands, page, userEvent } from "vitest/browser";
import { ProjectId } from "@usine/core/project";
import { RunId } from "@usine/core/run";
import { runDetailQuery } from "~/lib/runs/queries";
import { RepositoryName } from "@usine/core/repository";
import { overviewQuery } from "~/lib/overview";
import { deskQuery } from "~/lib/desk/queries";
import { configurationQuery } from "~/lib/configuration/queries";
import { configurationFixture } from "~/lib/configuration/fixture";
import { boardOverview, boardPlanRun, boardStalled } from "~/lib/projects/fixture";
import { routeTree } from "~/route-tree.gen";
import "~/index.css";

let host: HTMLDivElement;
let root: Root;
let client: QueryClient;
let router: ReturnType<typeof createRouter>;

/** The whole overview that the server answers, which each test sets. */
let searchable: ReadyOverview;

// The palette reads the whole overview to search cards. Navigation to an uncached detail still
// resolves its URL and displays the server's refusal.
globalThis.fetch = async (input) => {
  const url = new URL(input instanceof Request ? input.url : String(input), location.href);
  return url.pathname === "/api/views/overview"
    ? new Response(JSON.stringify(encodeOverview(searchable)), {
        headers: { "content-type": "application/json" },
      })
    : new Response(
        JSON.stringify({
          code: "usine.item_not_found",
          data: { repository: "board-test/repo", item: 9 },
          message: "Item board-test/repo#9 isn't on the board.",
        }),
        { status: 404, headers: { "content-type": "application/json" } },
      );
};

beforeEach(async () => {
  await commands.taskListAvatarResponse();
  document.documentElement.classList.add("dark");
  await page.viewport(1440, 900);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  const overview = boardOverview();
  searchable = ReadyOverview.make({
    ...overview,
    projects: overview.projects.map((project) =>
      ProjectView.make({
        ...project,
        id: ProjectId.make("product"),
        name: "Product",
        repository: RepositoryName.make("board-test/primary"),
        repositories: [RepositoryName.make("board-test/primary"), project.repository],
        runs: [
          RunSummaryView.make({
            ...boardPlanRun(),
            attempts: boardPlanRun().attempts.map((attempt) => AttemptSummaryView.make(attempt)),
          }),
          ...project.board.lanes.flatMap(({ items }) => items.flatMap(boardTaskRuns)),
        ],
      }),
    ),
  });
  seedViews(client, searchable);
  client.setQueryData(
    deskQuery().queryKey,
    DeskView.make({
      running: [],
      notMoving: boardStalled(),
      lastOutcomes: [],
      workers: [],
      polls: [],
    }),
  );
  client.setQueryData(configurationQuery().queryKey, configurationFixture());
  client.setQueryData(sessionQuery().queryKey, adminSession);
  router = createRouter({
    routeTree,
    context: { queryClient: client },
    history: createMemoryHistory({ initialEntries: ["/projects/product/tasks"] }),
  });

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
  await expect.element(page.getByRole("heading", { name: "Tasks", level: 1 })).toBeVisible();
});
afterEach(() => {
  flushSync(() => root.unmount());
  client.clear();
  host.remove();
});
const dialog = () => page.getByRole("dialog", { name: "Commands", exact: true });
const search = async (text: string) => {
  await page.getByRole("button", { name: "Open commands", exact: true }).click();
  await dialog().getByRole("combobox").fill(text);
};
const settled = () =>
  expect
    .poll(
      () =>
        dialog()
          .element()
          .getAnimations()
          .filter((animation) => animation.playState === "running").length,
    )
    .toBe(0);
const selection = () =>
  dialog()
    .getByRole("option")
    .elements()
    .map((option) => option.getAttribute("data-selected"));

it("navigates to project boards, task lists, a project's Loops, and Instance pages with keyboard selection", async () => {
  await page.screenshot({ path: "../../../../../.impeccable/review/operator-count-refresh.png" });
  await search("Product board");
  await settled();
  await page.screenshot({ path: "../../../../../.impeccable/review/commands-desktop.png" });
  await expect
    .element(dialog().getByRole("option", { name: "Product · Board", exact: true }))
    .toHaveAttribute("aria-selected", "true");
  await userEvent.keyboard("{ArrowDown}");
  await expect
    .element(dialog().getByRole("option").nth(1))
    .toHaveAttribute("data-selected", "true");
  expect(selection()).toEqual(selection().map((_, index) => String(index === 1)));
  await userEvent.keyboard("{ArrowUp}");
  await expect
    .element(dialog().getByRole("option", { name: "Product · Board", exact: true }))
    .toHaveAttribute("data-selected", "true");
  await userEvent.keyboard("{Enter}");
  await expect
    .poll(() => router.state.location.pathname, { timeout: 5_000 })
    .toBe("/projects/product");
  await search("Product tasks");
  await expect
    .element(dialog().getByRole("option", { name: "Product · Tasks", exact: true }))
    .toHaveAttribute("aria-selected", "true");
  await userEvent.keyboard("{Enter}");
  await expect
    .poll(() => router.state.location.pathname, { timeout: 5_000 })
    .toBe("/projects/product/tasks");
  await search("Product Loops");
  await expect
    .element(dialog().getByRole("option", { name: "Product · Loops", exact: true }))
    .toHaveAttribute("aria-selected", "true");
  await userEvent.keyboard("{Enter}");
  await expect
    .poll(() => router.state.location.pathname, { timeout: 5_000 })
    .toBe("/projects/product/loops");
  await search("Instance Agents");
  await expect
    .element(dialog().getByRole("option", { name: "Instance · Agents", exact: true }))
    .toHaveAttribute("aria-selected", "true");
  await userEvent.keyboard("{Enter}");
  await expect
    .poll(() => router.state.location.pathname, { timeout: 5_000 })
    .toBe("/configuration/agents");
});

it("lists project Loops, no project Settings, and no Instance pages with the essential pages", async () => {
  const current = client.getQueryData(overviewQuery().queryKey);
  assert(current?._tag === "Ready");
  client.setQueryData(
    overviewQuery().queryKey,
    ReadyNavigationView.make({ ...current, webPages: "essential" }),
  );
  await page.getByRole("button", { name: "Open commands", exact: true }).click();
  await expect
    .element(dialog().getByRole("option", { name: "Overview", exact: true }))
    .toBeVisible();
  await expect
    .element(dialog().getByRole("option", { name: "Product · Tasks", exact: true }))
    .toBeVisible();
  expect(
    dialog()
      .getByRole("option", { name: /^Instance · / })
      .elements(),
  ).toHaveLength(0);
  await expect
    .element(dialog().getByRole("option", { name: "Product · Loops", exact: true }))
    .toBeVisible();
  expect(
    dialog().getByRole("option", { name: "Product · Settings", exact: true }).elements(),
  ).toHaveLength(0);
});

it("finds a secondary repository task by a linked pull request and preserves its repository", async () => {
  await search("#31");
  await dialog()
    .getByRole("option", { name: /Redesign the Board/u })
    .click();
  await expect
    .poll(() => router.state.location.pathname, { timeout: 5_000 })
    .toBe("/projects/product/tasks/9");
  expect(router.state.location.search).toMatchObject({ repository: "board-test/repo" });
});

it("finds related runs by item number and can select a run by its identifier", async () => {
  await search("#9");
  await expect
    .element(dialog().getByRole("option", { name: /Run run-rede · implement/u }))
    .toBeVisible();
  await dialog().getByRole("combobox").fill("run-redesign-plan");
  await userEvent.keyboard("{Enter}");
  await expect
    .poll(() => router.state.location.pathname)
    .toBe("/projects/product/runs/run-redesign-plan");
});

it("removes board commands after navigation and changes the available fold action", async () => {
  await search("Product board");
  await dialog().getByRole("option", { name: "Product · Board", exact: true }).click();
  await expect
    .poll(() => router.state.location.pathname, { timeout: 5_000 })
    .toBe("/projects/product");
  await search("Open Done lane");
  await dialog().getByRole("option", { name: "Open Done lane", exact: true }).click();
  await search("Fold Done lane");
  await expect
    .element(dialog().getByRole("option", { name: "Fold Done lane", exact: true }))
    .toBeVisible();
  await dialog().getByRole("combobox").fill("board-test/repo tasks");
  await dialog().getByRole("option", { name: "Product · Tasks", exact: true }).click();
  await expect
    .poll(() => router.state.location.pathname, { timeout: 5_000 })
    .toBe("/projects/product/tasks");
  await search("Done lane");
  await expect
    .element(dialog().getByRole("option", { name: "Fold Done lane", exact: true }))
    .not.toBeInTheDocument();
  await expect
    .element(dialog().getByRole("option", { name: "Open Done lane", exact: true }))
    .not.toBeInTheDocument();
});

/** Opens the drawer of `run-salvage`, which waits for approval, beside the project's board. */
const openRunDrawer = async () => {
  await router.navigate({
    to: "/projects/$project",
    params: { project: ProjectId.make("product") },
  });
  const run = boardOverview()
    .projects.flatMap(({ board }) =>
      board.lanes.flatMap(({ items }) => items.flatMap(boardTaskRuns)),
    )
    .find(({ id }) => id === "run-salvage");
  if (run === undefined) throw new Error("Missing waiting run fixture");
  client.setQueryData(
    runDetailQuery(client, run.id).queryKey,
    RunDetailView.make({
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
      eventDedupKey: "event",
      eventPayload: {},
      transcript: [],
      sessionState: [],
      earlierTranscript: [],
    }),
  );
  await router.navigate({ to: ".", search: { run: RunId.make("run-salvage") } });
  await expect
    .element(page.getByText("Waiting for approval", { exact: true }).last())
    .toBeVisible();
};

it("uses drawer actions while open and restores the underlying page commands after closing", async () => {
  await openRunDrawer();
  await userEvent.keyboard("{Control>}k{/Control}");
  await dialog().getByRole("combobox").fill("Approve");
  await expect
    .element(dialog().getByRole("option", { name: "Approve · run-salvage", exact: true }))
    .toBeVisible();
  await dialog().getByRole("combobox").fill("Done lane");
  await expect
    .element(dialog().getByRole("option", { name: "Open Done lane", exact: true }))
    .not.toBeInTheDocument();
  await dialog().getByRole("combobox").fill("Cancel run-salvage");
  await dialog().getByRole("option", { name: "Cancel run · run-salvage", exact: true }).click();
  await expect
    .element(page.getByRole("menuitem", { name: "Confirm cancel", exact: true }))
    .toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("menu")).not.toBeInTheDocument();
  await page.getByRole("button", { name: "Close", exact: true }).click();
  await search("Done lane");
  await expect
    .element(dialog().getByRole("option", { name: "Open Done lane", exact: true }))
    .toBeVisible();
  await dialog().getByRole("combobox").fill("Approve run-salvage");
  await expect
    .element(dialog().getByRole("option", { name: "Approve · run-salvage", exact: true }))
    .not.toBeInTheDocument();
});

it("keeps the drawer when Escape closes the run's menu as soon as Cancel run opens it", async () => {
  await openRunDrawer();
  let escaped = false;
  // Presses Escape in the task that shows the entry, before a scheduled frame moves the focus to it.
  const shown = new MutationObserver(() => {
    if (page.getByRole("menuitem", { name: "Confirm cancel", exact: true }).elements().length === 0)
      return;
    shown.disconnect();
    document.activeElement?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
    escaped = true;
  });
  await userEvent.keyboard("{Control>}k{/Control}");
  await dialog().getByRole("combobox").fill("Cancel run-salvage");
  shown.observe(document.body, { childList: true, subtree: true });
  await dialog().getByRole("option", { name: "Cancel run · run-salvage", exact: true }).click();
  await expect.poll(() => escaped).toBe(true);
  await expect.element(page.getByRole("menu")).not.toBeInTheDocument();
  expect(router.state.location.search).toMatchObject({ run: "run-salvage" });
  await expect
    .element(page.getByRole("button", { name: "More actions", exact: true }))
    .toHaveFocus();
});

it("runs the option that matches the text when Enter follows the last character at once", async () => {
  await page.getByRole("button", { name: "Open commands", exact: true }).click();
  await expect
    .element(dialog().getByRole("option", { name: "Overview", exact: true }))
    .toHaveAttribute("aria-selected", "true");
  const input = dialog().getByRole("combobox").element();
  assert(input instanceof HTMLInputElement);
  // One task sends both events, so no scheduled render runs between them.
  input.setRangeText("Instance Agents");
  input.dispatchEvent(new InputEvent("input", { bubbles: true }));
  input.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
  );
  await expect.poll(() => router.state.location.pathname).toBe("/configuration/agents");
});
