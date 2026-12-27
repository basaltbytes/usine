// @module-tag timing
import { seedViews } from "~/features/projects/views-fixture";
import { adminAccess, adminSession } from "~/lib/testing/access";
import { AccessContext, sessionQuery } from "~/lib/permissions";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { ItemKey } from "@usine/core/item";
import { ProjectId } from "@usine/core/project";
import {
  BoardItemLink,
  BoardTaskView,
  BoardView,
  WritableBoardLaneView,
  boardTaskRuns,
} from "@usine/api/board";
import { DeskView } from "@usine/api/desk";
import { FactoryOverview, ProjectView, ReadyOverview } from "@usine/api/overview";
import { Schema } from "effect";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { commands, page } from "vitest/browser";
import { isCountedLane } from "~/features/projects/lib/board";
import { deskQuery } from "~/lib/desk/queries";
import { boardOverview } from "~/lib/projects/fixture";
import { routeTree } from "~/route-tree.gen";
import "~/index.css";

let host: HTMLDivElement;
let root: Root;
let client: QueryClient;

/** An overview whose project has one lane, "Ready", with `count` cards of two heights. */
const overviewOf = (count: number) => {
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
  const items = Array.from({ length: count }, (_, index) => {
    const itemKey = ItemKey.make(`${template.itemKey}:${index}`);
    const title = `Task ${index}${index % 2 === 0 ? "" : " with a title of several lines".repeat(4)}`;
    return BoardTaskView.make({
      ...template,
      itemKey,
      title,
      items: template.items.map((item) => BoardItemLink.make({ ...item, itemKey, title })),
    });
  });
  const board = BoardView.make({
    failures: [],
    lanes: [WritableBoardLaneView.make({ ...lane, items, totalItems: count })],
  });
  return ReadyOverview.make({
    projects: [ProjectView.make({ ...project, id: ProjectId.make(`list-${count}`), board })],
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

const topOf = (title: RegExp) => page.getByText(title).element().getBoundingClientRect().top;

// Catches a lane that is back at its top after a card opened its task, and a long lane whose rows
// lose their heights, so that the same position shows other cards.
it.each([12, 60])("returns to the same card in a lane of %i cards", async (count) => {
  const project = `list-${count}`;
  const router = await mount(`/projects/${project}`, overviewOf(count));
  const lane = () => page.getByLabelText(/ cards$/u).element();
  await expect.element(page.getByText("Task 0", { exact: true })).toBeVisible();
  // In steps, as a wheel does, so that the lane measures each row.
  for (let step = 1; step <= 8; step += 1) {
    lane().scrollTop = step * 100;
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
  }
  // A click brings a card that is out of view into view, so do that before the measure.
  await page.getByText("Task 6", { exact: true }).hover();
  const before = topOf(/^Task 6$/u);
  expect(lane().scrollTop).toBeGreaterThan(300);

  await page.getByText("Task 6", { exact: true }).click();
  // The board stays on screen until the task is loaded.
  await expect.element(page.getByLabelText(/ cards$/u)).not.toBeInTheDocument();
  expect(router.state.location.pathname).toContain("/tasks/");
  await router.navigate({ to: "/projects/$project", params: { project } });
  await expect.element(page.getByLabelText(/ cards$/u)).toBeVisible();

  expect(Math.abs(topOf(/^Task 6$/u) - before)).toBeLessThan(2);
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
  scroller().scrollTop = 700;
  await new Promise(requestAnimationFrame);
  await new Promise(requestAnimationFrame);

  await router.navigate({ to: "/projects/$project", params: { project } });
  await expect.element(page.getByLabelText(/ cards$/u)).toBeVisible();
  await router.navigate({ to: "/projects/$project/tasks", params: { project } });
  await expect.poll(() => scroller().scrollTop).toBe(700);
});
