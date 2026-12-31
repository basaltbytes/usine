// @module-tag timing
import { seedViews } from "~/features/projects/views-fixture";
import { adminAccess, adminSession } from "~/lib/testing/access";
import { cardRuns } from "~/lib/testing/card";
import { projectId } from "~/lib/overview";
import { AccessContext, sessionQuery } from "~/lib/permissions";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { Schema } from "effect";
import { allowed, refused } from "@usine/core/can";
import { Message, MessageCode } from "@usine/core/message";
import { StateLaneSource, LaneName } from "@usine/core/project";
import { RepositoryName } from "@usine/core/repository";
import { ItemKey, PullRequestNumber } from "@usine/core/item";
import { DeskView } from "@usine/api/desk";
import {
  BoardItemLink,
  BoardLaneId,
  BoardTaskView,
  BoardView,
  ReadOnlyBoardLaneView,
  UncardedRunView,
} from "@usine/api/board";
import { NeedsSetupOverview, ProjectView, ReadyOverview } from "@usine/api/overview";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { page, userEvent } from "vitest/browser";
import { deskQuery } from "~/lib/desk/queries";
import { routeTree } from "~/route-tree.gen";
import { boardOverview, openedIssueOverview } from "~/lib/projects/fixture";
import { ChangeNotice } from "@usine/api/changes";
import { invalidateChanges } from "~/lib/changes";
import "~/index.css";

const repository = RepositoryName.make("basaltbytes/usine");
const projectWith = (backlog: ReadonlyArray<BoardTaskView>) =>
  ProjectView.make({
    repository,
    status: "clear",
    runs: [],
    labels: [],
    preflightFindings: [],
    board: BoardView.make({
      failures: [],
      lanes: ["Backlog", "Ready", "Developing", "Review", "Finishing", "Done"].map((name) =>
        ReadOnlyBoardLaneView.make({
          id: BoardLaneId.make(name),
          name: LaneName.make(name),
          origin: "authored",
          sources: [],
          items: name === "Backlog" ? backlog : [],
          totalItems: name === "Backlog" ? backlog.length : 0,
        }),
      ),
    }),
  });
const project = projectWith([]);

/** Returns `count` copies of a fixture card, each with its own Item. */
const manyTasks = (count: number): ReadonlyArray<BoardTaskView> => {
  const [template] = boardOverview().projects.flatMap(({ board }) =>
    board.lanes.flatMap(({ items }) => items),
  );
  if (template === undefined) throw new Error("The board fixture has no cards");
  return Array.from({ length: count }, (_, index) => {
    const number = PullRequestNumber.make(1000 + index);
    const itemKey = ItemKey.make(`${repository}:${number}`);
    const item = BoardItemLink.make({
      itemKey,
      kind: template.kind,
      number,
      title: `Task ${number}`,
      url: template.url,
      state: template.state,
    });
    return BoardTaskView.make({
      ...template,
      ...item,
      items: [item],
      ...cardRuns([], null),
      run: null,
      pullRequest: null,
    });
  });
};
const browserFetch = globalThis.fetch;
let respond: typeof globalThis.fetch = browserFetch;
globalThis.fetch = (...args) => respond(...args);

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
  queryClient.setQueryData(
    deskQuery().queryKey,
    DeskView.make({ running: [], notMoving: [], lastOutcomes: [], workers: [], polls: [] }),
  );
  seedViews(
    queryClient,
    ReadyOverview.make({ projects: [project], loops: [], needsYou: [], webPages: "all" }),
  );
});

afterEach(() => {
  flushSync(() => root.unmount());
  queryClient.clear();
  host.remove();
});

const mountBoard = async (width: number, path = "/projects/basaltbytes/usine") => {
  await page.viewport(width, 800);
  queryClient.setQueryData(sessionQuery().queryKey, adminSession);
  const router = createRouter({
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
  await expect.element(page.getByText("Backlog", { exact: true })).toBeVisible();
  return router;
};

const lane = (name: string) => page.getByLabelText(`${name} lane`).element();
const board = () => page.getByLabelText(`${repository} project board`).element();
const expectLaneReachable = (name: string) => {
  const viewport = board().getBoundingClientRect();
  const bounds = lane(name).getBoundingClientRect();
  expect(bounds.left).toBeGreaterThanOrEqual(viewport.left - 1);
  expect(bounds.right).toBeLessThanOrEqual(Math.min(viewport.right, window.innerWidth) + 1);
};
const visitBothEnds = async () => {
  const viewport = board();
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth + 1);
  viewport.scrollLeft = viewport.scrollWidth;
  await expect.poll(() => viewport.scrollLeft).toBeGreaterThan(0);
  expectLaneReachable("Done");
  viewport.scrollLeft = 0;
  await expect.poll(() => viewport.scrollLeft).toBe(0);
  expectLaneReachable("Backlog");
};

it("shows New issue only while the project permits creation and setup is complete", async () => {
  const id = projectId(project);
  const denied = refused(
    Message.make({
      code: MessageCode.make("access.denied"),
      data: { needs: "operate", project: id },
      message: `You need the operate permission on ${id}.`,
    }),
  );
  const configured = ProjectView.make({
    ...project,
    id,
    repositories: [repository],
    can: { ...project.can, createIssue: allowed },
  });
  const overview = { projects: [configured], loops: [], needsYou: [], webPages: "all" } as const;
  seedViews(queryClient, NeedsSetupOverview.make({ ...overview, errorTag: "MissingCredentials" }));
  await mountBoard(1024);
  const action = page.getByRole("button", { name: "New issue" });
  await expect.element(action).not.toBeInTheDocument();

  seedViews(queryClient, ReadyOverview.make(overview));
  await expect.element(action).toBeVisible();

  const viewer = ProjectView.make({
    ...configured,
    can: { ...configured.can, createIssue: denied },
  });
  seedViews(queryClient, ReadyOverview.make({ ...overview, projects: [viewer] }));
  await expect.element(action).not.toBeInTheDocument();
});

it("keeps both Board ends reachable when the desktop sidebar is expanded and collapsed", async () => {
  await mountBoard(1024);
  // Scrolling the page horizontally must not move the first lane under the fixed navigation.
  window.scrollTo({ left: board().getBoundingClientRect().left / 2, top: 0 });
  const navigation = page.getByRole("link", { name: "usine", exact: true });
  const navigationRight = navigation.element().getBoundingClientRect().right;
  expect(lane("Backlog").getBoundingClientRect().left).toBeGreaterThanOrEqual(navigationRight);
  await visitBothEnds();
  await page.getByRole("button", { name: "Toggle Sidebar" }).click();
  await expect
    .poll(() => navigation.element().getBoundingClientRect().right)
    .toBeLessThanOrEqual(0);
  await visitBothEnds();
  await page.getByRole("button", { name: "Toggle Sidebar" }).click();
  await expect
    .poll(() => navigation.element().getBoundingClientRect().right)
    .toBeCloseTo(navigationRight, 0);
  await visitBothEnds();
});

it("scrolls every lane inside a narrow viewport without moving the page beneath navigation", async () => {
  await mountBoard(390);
  await visitBothEnds();
  await page.getByRole("button", { name: "Toggle Sidebar" }).click();
  await expect.element(page.getByRole("dialog", { name: "Sidebar" })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("dialog", { name: "Sidebar" })).not.toBeInTheDocument();
  await visitBothEnds();
});

it.each([404, 500])(
  "shows Project not found only for a removed board (HTTP %s)",
  async (status) => {
    await mountBoard(1024);
    const originalFetch = respond;
    respond = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input), location.href);
      if (!url.pathname.startsWith("/api/views/projects/")) return originalFetch(input, init);
      return new Response(
        JSON.stringify(
          status === 404
            ? {
                code: "usine.project_not_found",
                data: { project: projectId(project) },
                message: `Project ${projectId(project)} was not found.`,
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
    };
    try {
      await invalidateChanges(
        queryClient,
        ChangeNotice.make({
          revision: 1,
          reset: false,
          changes: [{ kind: "project", id: projectId(project) }],
        }),
      );
      if (status === 404) {
        await expect.element(page.getByText("Project not found", { exact: true })).toBeVisible();
        await expect
          .element(
            page.getByText(
              `No project has the ID ${projectId(project)}. An instance admin creates a project with New project in the sidebar.`,
              { exact: true },
            ),
          )
          .toBeVisible();
        await expect
          .element(page.getByLabelText(`${repository} project board`))
          .not.toBeInTheDocument();
      } else {
        await expect.element(page.getByLabelText(`${repository} project board`)).toBeVisible();
        await expect
          .element(page.getByText("Project not found", { exact: true }))
          .not.toBeInTheDocument();
      }
    } finally {
      respond = originalFetch;
    }
  },
);

it("loads every Done card as the virtual lane scrolls", async () => {
  const cards = manyTasks(120);
  const done = ReadOnlyBoardLaneView.make({
    id: BoardLaneId.make("Done"),
    name: LaneName.make("Done"),
    origin: "authored",
    sources: [StateLaneSource.make({ state: "issue-closed" })],
    items: [],
    totalItems: cards.length,
  });
  const view = ProjectView.make({
    ...project,
    board: BoardView.make({
      failures: [],
      lanes: [...project.board.lanes.filter(({ name }) => name !== "Done"), done],
    }),
  });
  seedViews(
    queryClient,
    ReadyOverview.make({ projects: [view], loops: [], needsYou: [], webPages: "all" }),
  );
  const offsets: number[] = [];
  const originalFetch = respond;
  respond = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href);
    if (!url.pathname.endsWith("/lanes/Done/items")) return originalFetch(input, init);
    const offset = Number(url.searchParams.get("offset") ?? 0);
    offsets.push(offset);
    const items = cards.slice(offset, offset + 50);
    return new Response(
      JSON.stringify({
        items: Schema.encodeSync(Schema.Array(BoardTaskView))(items),
        total: cards.length,
        nextOffset: offset + items.length < cards.length ? offset + items.length : null,
      }),
      { headers: { "content-type": "application/json" } },
    );
  };
  try {
    await mountBoard(1024);
    const viewport = board();
    viewport.scrollLeft = viewport.scrollWidth;
    await page.getByRole("region", { name: "Done lane", exact: true }).getByRole("button").click();
    await expect.element(page.getByRole("link", { name: "Task 1000", exact: true })).toBeVisible();
    const scroller = page.getByLabelText("Done cards").element();
    for (const offset of [50, 100]) {
      scroller.scrollTop = scroller.scrollHeight;
      await expect
        .poll(() => {
          scroller.scrollTop = scroller.scrollHeight;
          return offsets.includes(offset);
        })
        .toBe(true);
    }
    await expect
      .poll(() => {
        scroller.scrollTop = scroller.scrollHeight;
        return scroller.textContent;
      })
      .toContain("Task 1119");
    await expect.element(page.getByRole("link", { name: "Task 1119", exact: true })).toBeVisible();
    expect(scroller.querySelectorAll("h3").length).toBeLessThan(50);
    expect(offsets).toEqual([0, 50, 100]);
  } finally {
    respond = originalFetch;
  }
});

/** Returns `openedIssueOverview` with its Runs without a card replaced by the result of `change`. */
const withUncardedRuns = (
  change: (runs: ReadonlyArray<UncardedRunView>) => ReadonlyArray<UncardedRunView>,
) => {
  const overview = openedIssueOverview();
  return ReadyOverview.make({
    ...overview,
    projects: overview.projects.map((project) =>
      ProjectView.make({ ...project, uncardedRuns: change(project.uncardedRuns) }),
    ),
  });
};
const uncardedRows = () => page.getByRole("table").getByRole("row");

it("opens the run of each row without a card, and the task of the issue that a run opened", async () => {
  seedViews(queryClient, openedIssueOverview());
  const router = await mountBoard(1440, "/projects/board-test-repo");
  const opened = uncardedRows().filter({ hasText: "MANYWALLS-CONVEX-M Error: write conflict" });
  const quiet = uncardedRows().filter({ hasText: "MANYWALLS-CONVEX-N Error: request timed out" });
  expect(quiet.getByRole("link").elements()).toHaveLength(0);
  const openRun = () => router.state.location.search.run;
  for (const [row, run] of [
    [opened, "triage-opened"],
    [quiet, "triage-quiet"],
  ] as const) {
    await row.getByRole("cell", { name: "triage", exact: true }).click();
    await expect.poll(openRun).toBe(run);
    await expect.element(page.getByRole("dialog")).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.poll(openRun).toBeUndefined();
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  }

  await opened.getByRole("link", { name: "Issue #162, open" }).click();
  await expect
    .poll(() => router.state.location.pathname)
    .toBe("/projects/board-test-repo/tasks/162");
  expect(router.state.location.search.repository).toBe("board-test/repo");
  expect(openRun()).toBeUndefined();
});

it("shows None for a run whose item has no name", async () => {
  seedViews(
    queryClient,
    withUncardedRuns((runs) => runs.map((run) => UncardedRunView.make({ ...run, item: null }))),
  );
  await mountBoard(1440, "/projects/board-test-repo");
  await expect
    .element(uncardedRows().getByRole("cell", { name: "None", exact: true }))
    .toBeVisible();
  await expect.element(page.getByRole("table")).not.toMatchTextContent("790921572");
});

it.each([1, 12])(
  "keeps the item's name and %s issue links clear of the state on a phone",
  async (count) => {
    seedViews(
      queryClient,
      withUncardedRuns((runs) =>
        runs.map(({ issues, ...run }) =>
          UncardedRunView.make({
            ...run,
            issues: issues.flatMap((issue) =>
              Array.from({ length: count }, (_, index) =>
                BoardItemLink.make({
                  ...issue,
                  itemKey: ItemKey.make(`${issue.itemKey}/${index}`),
                  number: PullRequestNumber.make(issue.number + index),
                }),
              ),
            ),
          }),
        ),
      ),
    );
    await mountBoard(390, "/projects/board-test-repo");
    const row = uncardedRows().filter({ hasText: "MANYWALLS-CONVEX-M Error: write conflict" });
    const links = row.getByRole("link").elements();
    expect(links).toHaveLength(count);
    const name = row.getByText("MANYWALLS-CONVEX-M Error: write conflict").element();
    expect(name.getBoundingClientRect().width).toBeGreaterThan(200);
    const state = row.getByRole("cell", { name: "Succeeded" }).element().getBoundingClientRect();
    for (const link of links)
      expect(link.getBoundingClientRect().right).toBeLessThanOrEqual(state.left);
  },
);
