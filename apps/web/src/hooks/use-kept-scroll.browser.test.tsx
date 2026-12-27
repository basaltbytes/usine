// @module-tag timing
import { seedViews } from "~/features/projects/views-fixture";
import { adminAccess, adminSession } from "~/lib/testing/access";
import { AccessContext, sessionQuery } from "~/lib/permissions";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { ItemKey, PullRequestNumber } from "@usine/core/item";
import { LaneName, ProjectId } from "@usine/core/project";
import { RepositoryName } from "@usine/core/repository";
import {
  BoardItemLink,
  BoardLaneId,
  BoardTaskView,
  BoardView,
  WritableBoardLaneView,
  boardTaskRuns,
} from "@usine/api/board";
import { DeskView } from "@usine/api/desk";
import { FactoryOverview, ProjectView, ReadyOverview } from "@usine/api/overview";
import { TaskView } from "@usine/api/task";
import { Schema } from "effect";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { commands, page } from "vitest/browser";
import { isCountedLane } from "~/features/projects/lib/board";
import { deskQuery } from "~/lib/desk/queries";
import { boardOverview } from "~/lib/projects/fixture";
import { quietTask } from "~/lib/tasks/fixture";
import { taskQuery } from "~/lib/tasks/queries";
import { taskPageView } from "~/lib/testing/views";
import { routeTree } from "~/route-tree.gen";
import "~/index.css";

let host: HTMLDivElement;
let root: Root;
let client: QueryClient;

/**
 * An overview whose `projects` each have the lane "Ready", with `count` cards of two heights, and
 * a lane for each of `others`.
 */
const overviewOf = (
  count: number,
  projects: ReadonlyArray<string> = [`list-${count}`],
  others: ReadonlyArray<string> = [],
) => {
  const [project] = boardOverview().projects;
  // Tasks lists only the tasks with a run.
  const hasRun = (task: BoardTaskView) => boardTaskRuns(task).length > 0;
  const lane = project?.board.lanes.find(
    (candidate) =>
      candidate._tag === "WritableBoardLane" &&
      !isCountedLane(candidate) &&
      candidate.items.some(hasRun),
  );
  const template = lane?.items.find(hasRun);
  if (project === undefined || lane?._tag !== "WritableBoardLane" || template === undefined)
    throw new Error("Missing board fixture");
  const cards = (name: string) =>
    Array.from({ length: count }, (_, index) => {
      const itemKey = ItemKey.make(`${template.itemKey}:${name}:${index}`);
      const title = `${name} ${index}${index % 2 === 0 ? "" : " with a title of several lines".repeat(4)}`;
      return BoardTaskView.make({
        ...template,
        itemKey,
        title,
        items: template.items.map((item) => BoardItemLink.make({ ...item, itemKey, title })),
      });
    });
  const board = BoardView.make({
    failures: [],
    lanes: [
      WritableBoardLaneView.make({
        ...lane,
        name: LaneName.make("Ready"),
        items: cards("Task"),
        totalItems: count,
      }),
      ...others.map((name) =>
        WritableBoardLaneView.make({
          ...lane,
          id: BoardLaneId.make(`authored:${name}`),
          name: LaneName.make(name),
          items: cards(name),
          totalItems: count,
        }),
      ),
    ],
  });
  return ReadyOverview.make({
    projects: projects.map((id) => ProjectView.make({ ...project, id: ProjectId.make(id), board })),
    loops: [],
    needsYou: [],
    webPages: "all",
  });
};

beforeEach(async () => {
  await page.viewport(1280, 600);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
});
afterEach(() => {
  flushSync(() => root.unmount());
  client.clear();
  host.remove();
});

const mount = async (path: string, overview: ReadyOverview) => {
  await commands.boardResponses(JSON.stringify(Schema.encodeSync(FactoryOverview)(overview)), 200);
  seedViews(client, overview);
  client.setQueryData(sessionQuery().queryKey, adminSession);
  client.setQueryData(
    deskQuery().queryKey,
    DeskView.make({ running: [], notMoving: [], lastOutcomes: [], workers: [], polls: [] }),
  );
  const router = createRouter({
    routeTree,
    context: { queryClient: client },
    history: createMemoryHistory({ initialEntries: [path] }),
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
  return router;
};

/** Scrolls `element`, and waits until the page has handled the scroll. */
const scrollTo = async (element: Element, position: { left?: number; top?: number }) => {
  element.scrollTo({ ...position, behavior: "instant" });
  await new Promise(requestAnimationFrame);
  await new Promise(requestAnimationFrame);
};

/** The title of a card in the lane on screen. Its tooltip has the same text, outside the lane. */
const titled = (title: string) => page.getByLabelText(/ cards$/u).getByText(title, { exact: true });
const topOf = (title: string) => titled(title).element().getBoundingClientRect().top;

// Catches a lane that is back at its top after a card opened its task, and a long lane whose rows
// lose their heights, so that the same position shows other cards.
it.each([12, 60])("returns to the same card in a lane of %i cards", async (count) => {
  const project = `list-${count}`;
  const repository = RepositoryName.make("board-test/repo");
  const number = PullRequestNumber.make(18);
  const task = TaskView.make({ ...quietTask(), repository, number });
  client.setQueryData(taskQuery(repository, number).queryKey, taskPageView(task));
  const router = await mount(`/projects/${project}`, overviewOf(count));
  const lane = () => page.getByLabelText(/ cards$/u).element();
  await expect.element(page.getByText("Task 0", { exact: true })).toBeVisible();
  // In steps, as a wheel does, so that the lane measures each row.
  for (let step = 1; step <= 8; step += 1) {
    await scrollTo(lane(), { top: step * 100 });
  }
  // A click brings a card that is out of view into view, so do that before the measure.
  await titled("Task 6").hover();
  const before = topOf("Task 6");
  expect(lane().scrollTop).toBeGreaterThan(300);

  await titled("Task 6").click();
  // The board stays on screen until the task is loaded.
  await expect
    .element(page.getByRole("heading", { level: 1 }))
    .toMatchTextContent("Document the cycle budget reset");
  expect(router.state.location.pathname).toBe(`/projects/${project}/tasks/18`);
  await router.navigate({ to: "/projects/$project", params: { project } });
  await expect.element(page.getByLabelText(/ cards$/u)).toBeVisible();

  expect(Math.abs(topOf("Task 6") - before)).toBeLessThan(2);
});

// Catches a lane that takes the position of the lane beside it or of the same lane in another
// project, and a board that is back at its first lane.
it("keeps the position of each lane and of each board", async () => {
  const router = await mount("/projects/one", overviewOf(12, ["one", "two"], ["Later"]));
  await page.viewport(500, 600);
  const area = (name: string) => page.getByLabelText(name, { exact: true }).element();
  const board = () => page.getByLabelText(/ project board$/u).element();
  const positions = () => [
    board().scrollLeft,
    area("Ready cards").scrollTop,
    area("Later cards").scrollTop,
  ];
  const open = async (project: string) => {
    await router.navigate({ to: "/projects/$project", params: { project } });
    await expect.element(page.getByLabelText("Later cards", { exact: true })).toBeInTheDocument();
  };
  await expect.element(page.getByText("Task 0", { exact: true })).toBeVisible();
  await scrollTo(board(), { left: 60 });
  await scrollTo(area("Ready cards"), { top: 300 });
  await scrollTo(area("Later cards"), { top: 120 });
  expect(positions()).toEqual([60, 300, 120]);

  await open("two");
  expect(positions()).toEqual([0, 0, 0]);
  await scrollTo(area("Ready cards"), { top: 200 });
  await open("one");
  expect(positions()).toEqual([60, 300, 120]);
  await open("two");
  expect(positions()).toEqual([0, 200, 0]);
});

// Catches an app that opens its lists where another one in the same browser page left them.
it("keeps no position for the next app", async () => {
  await mount("/projects/list-12", overviewOf(12));
  const lane = () => page.getByLabelText("Ready cards", { exact: true }).element();
  await expect.element(page.getByText("Task 0", { exact: true })).toBeVisible();
  await scrollTo(lane(), { top: 300 });
  flushSync(() => root.unmount());
  root = createRoot(host);
  await mount("/projects/list-12", overviewOf(12));
  await expect.element(page.getByText("Task 0", { exact: true })).toBeVisible();
  expect(lane().scrollTop).toBe(0);
});

// Catches a list page whose shared scrolling area keeps the position of the page before it.
it("returns to the same row in Tasks", async () => {
  const project = "list-40";
  const router = await mount(`/projects/${project}/tasks`, overviewOf(40));
  const scroller = () => {
    const element = document.querySelector("[data-scroll-root]");
    if (element === null) throw new Error("No scrolling area");
    return element;
  };
  await expect.element(page.getByRole("link", { name: / Task 0$/u })).toBeVisible();
  await scrollTo(scroller(), { top: 700 });

  await router.navigate({ to: "/projects/$project", params: { project } });
  await expect.element(page.getByLabelText(/ cards$/u)).toBeVisible();
  await router.navigate({ to: "/projects/$project/tasks", params: { project } });
  await expect.poll(() => scroller().scrollTop).toBe(700);
});
