// @module-tag timing
import { ItemKey, rawItemRef } from "@usine/core/item";
import { adminAccess } from "~/lib/testing/access";
import { AccessContext } from "~/lib/permissions";
import { QueryClient, QueryClientProvider, useSuspenseQuery } from "@tanstack/react-query";
import {
  CycleBudgetAsk,
  CycleBudgetAskId,
  CycleCount,
  CycleLimit,
  LoopCycleCount,
} from "@usine/core/cycle-budget";
import { EventId } from "@usine/core/event";
import { AttemptTask } from "@usine/core/attempt";
import { LaneName, ProjectId } from "@usine/core/project";
import { LoopName } from "@usine/core/loop";
import { RunId } from "@usine/core/run";
import { Claimed, CycleBlocked } from "@usine/core/run/submission";
import { RunAgainResult } from "@usine/core/run/again";
import { BehindRunView, StalledItemView } from "@usine/api/desk";
import { StallNote } from "./stall-note";
import { AttemptView, RunView, RunDetailView, RunSummaryView } from "@usine/api/run";
import { TaskView, TaskItemView, TaskLaneView } from "@usine/api/task";
import { BoardLaneId, BoardTaskView, boardTaskRuns } from "@usine/api/board";
import { refused } from "@usine/core/can";
import { Message, MessageCode } from "@usine/core/message";
import { FactoryOverview, type ReadyOverview } from "@usine/api/overview";
import { Record, Schema } from "effect";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { commands, page, userEvent } from "vitest/browser";
import { RouterProvider } from "@tanstack/react-router";
import { ProjectBoard } from "~/features/projects/board.page";
import { timestampLabel } from "~/lib/strings";
import { runAgainBlocked, runAgainProgress } from "~/lib/runs/strings";
import { overviewQuery } from "~/lib/overview";
import { projectQuery } from "~/features/projects/queries";
import { taskView } from "~/lib/tasks/fixture";
import { seedViews } from "~/features/projects/views-fixture";
import {
  boardOverview,
  boardOverviewReviewing,
  boardStalled,
  changeTasks,
} from "~/lib/projects/fixture";
import { memoryRouter } from "~/lib/testing/memory-router";
import { runCan } from "~/lib/testing/run-can";
import { runState } from "~/lib/testing/run-state";
import { TextTooltipProvider } from "~/components/text-tooltip";
import { keyboardTooltipText, tooltipText } from "~/lib/testing/tooltip";
import "~/index.css";

declare module "vitest/browser" {
  interface BrowserCommands {
    boardRunHistoryResponse: (body: string) => Promise<void>;
    boardRunHistoryRequests: () => Promise<ReadonlyArray<string>>;
    boardResponses: (overview: string, moveStatus: 200 | 503) => Promise<void>;
    delayRunAgain: (detail: string) => Promise<void>;
    releaseRunAgain: (
      status: 200 | 409,
      body: string,
    ) => Promise<{ readonly path: string; readonly body: unknown }>;
  }
}

let host: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;
let opened: Array<RunId>;
let overview: ReadyOverview;
let router: ReturnType<typeof memoryRouter>;

/** The ID of the fixture's project, which has no configured ID. */
const boardProject = ProjectId.make("board-test-repo");

const Board = () => {
  const { data } = useSuspenseQuery(overviewQuery());
  const { data: project } = useSuspenseQuery(projectQuery(boardProject));
  return (
    <ProjectBoard
      project={project}
      loops={data.loops}
      stalled={boardStalled()}
      disabled={false}
      openRun={(id) => opened.push(id)}
    />
  );
};

const lane = (name: string) => page.getByLabelText(`${name} lane`);
/** Opens the Done lane, which starts folded because it has only closed Items. */
const openDone = () => lane("Done").getByRole("button", { name: "Done 1" }).click();
const actions = (number: number) =>
  page.getByRole("button", { name: `Actions for issue #${number}`, exact: true });
const cardOf = (title: RegExp) => {
  const card = page.getByText(title).element().closest("[data-slot=card]");
  if (!(card instanceof HTMLElement)) throw new Error(`No card titled ${title}`);
  return card;
};
const runOf = (id: string): RunSummaryView => {
  const run = overview.projects
    .flatMap(({ board }) => board.lanes)
    .flatMap(({ items }) => items)
    .flatMap(boardTaskRuns)
    .find((candidate) => candidate.id === id);
  if (run === undefined) throw new Error(`No Run ${id}`);
  return run;
};
/** Returns the card row that contains the Run's state. */
const runLine = (card: HTMLElement, state: string) => {
  const row = page.elementLocator(card).getByText(state, { exact: true }).element().parentElement;
  if (row === null) throw new Error(`No ${state} Run line`);
  return row;
};
/** Returns the open menu's items and the number of separators between its groups. */
const menuContents = async () => {
  const menu = page.getByRole("menu");
  await expect.element(menu).toBeVisible();
  return {
    items: menu
      .getByRole("menuitem")
      .elements()
      .map((item) => item.textContent),
    separators: menu.element().querySelectorAll("[role=separator]").length,
  };
};

beforeEach(async () => {
  await page.viewport(1280, 800);
  overview = boardOverview();
  await commands.boardResponses(JSON.stringify(Schema.encodeSync(FactoryOverview)(overview)), 200);
  opened = [];
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  seedViews(queryClient, overview);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  router = memoryRouter(Board);
  await router.load();
  flushSync(() =>
    root.render(
      <AccessContext.Provider value={adminAccess}>
        <QueryClientProvider client={queryClient}>
          <TextTooltipProvider>
            <RouterProvider router={router} />
          </TextTooltipProvider>
        </QueryClientProvider>
      </AccessContext.Provider>,
    ),
  );
  await expect.element(lane("Backlog")).toBeVisible();
});

afterEach(() => {
  flushSync(() => root.unmount());
  queryClient.clear();
  host.remove();
});

const laneNames = () =>
  [...document.querySelectorAll("section[aria-label$=' lane']")].map((section) =>
    section.getAttribute("aria-label"),
  );

it("puts the lanes that accept moves first, Done and Unmapped last, and folds Done into a rail", async () => {
  expect(laneNames()).toEqual([
    "Backlog lane",
    "Ready lane",
    "In progress lane",
    "Review lane",
    "Merge lane",
    "Pull requests lane",
    "Done lane",
    "Unmapped lane",
  ]);
  await expect.element(page.getByText("8 lanes, 10 items", { exact: true })).toBeVisible();
  // A pull request that no Loop matches is shown like any other Task.
  await expect.element(lane("Pull requests").getByText(/^Bump vite/u)).toBeVisible();
  const rail = lane("Done").getByRole("button", { name: "Done 1" });
  await expect.element(rail).toHaveAttribute("aria-expanded", "false");
  expect(lane("Done").element().getBoundingClientRect().width).toBeLessThanOrEqual(40);
  await openDone();
  await expect.element(lane("Done").getByText(/^Show the salvage branch/u)).toBeVisible();
  await lane("Done").getByRole("button", { name: "Fold Done", exact: true }).click();
  await expect.element(lane("Done").getByRole("button", { name: "Done 1" })).toBeVisible();
});

it("shows the lane label description and names the fold button on hover and keyboard focus", async () => {
  const ready = lane("Ready");
  expect(await tooltipText(ready.getByText("ready-for-agent", { exact: true }))).toBe(
    "An agent may start work",
  );
  await openDone();
  const fold = lane("Done").getByRole("button", { name: "Fold Done", exact: true });
  expect(await tooltipText(fold)).toBe("Fold Done");
  expect(await keyboardTooltipText(fold)).toBe("Fold Done");
});

it("shows an empty lane at full width with its name, count, and labels", async () => {
  const merge = lane("Merge");
  expect(merge.element().getBoundingClientRect().width).toBeGreaterThan(200);
  await expect.element(merge.getByRole("heading", { name: "Merge 0" })).toBeVisible();
  await expect.element(merge.getByText("ready-to-merge", { exact: true })).toBeVisible();
  await expect.element(merge.getByText("No tasks", { exact: true })).toBeVisible();
});

it("names the loop holding an item in the stall note", async () => {
  const [entry] = boardStalled();
  if (entry === undefined) throw new Error("Missing stalled item");
  const stalled = StalledItemView.make({
    ...entry,
    reason: BehindRunView.make({
      loop: LoopName.make("merge-base"),
      runId: RunId.make("blocking"),
    }),
    action: null,
  });
  flushSync(() =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <TextTooltipProvider>
          <StallNote stalled={stalled} named={false}>
            {null}
          </StallNote>
        </TextTooltipProvider>
      </QueryClientProvider>,
    ),
  );
  await expect
    .element(page.getByText("Waiting for merge-base to finish on this item"))
    .toBeVisible();
});

it("names why a card is stalled, as the overview page does, with the one action that moves it again", async () => {
  const canceled = page.elementLocator(cardOf(/^Cache the label catalog/u));
  const note = canceled.element().querySelector("[data-slot=stall-note]");
  expect(note?.textContent).toMatch(/^implement Canceled \d+h ago, unchanged sinceRun again$/u);
  await expect.element(canceled.getByRole("button", { name: "Run again" })).toBeVisible();
  // The Run line of a waiting Run already shows the Loop.
  const waiting = page.elementLocator(cardOf(/^Retry salvage/u));
  expect(waiting.element().querySelector("[data-slot=stall-note] p")?.textContent).toBe(
    "Waiting for approval",
  );
  await expect.element(waiting.getByRole("button", { name: "Approve" })).toBeVisible();
  // A failed Run shows its failure note and Retry, without a stall note.
  const failed = cardOf(/^Pin GitHub Actions/u);
  expect(failed.querySelector("[data-slot=stall-note]")).toBeNull();
});

it("keeps the board open when approving a stalled run or clicking its refusal", async () => {
  const message = "This run isn't waiting for approval.";
  await commands.operationResponses(
    409,
    JSON.stringify({ code: "run.not_waiting", data: { state: "Running" }, message }),
    false,
  );
  const card = page.elementLocator(cardOf(/^Retry salvage/u));
  await card.getByRole("button", { name: "Approve" }).click();
  const refusal = card.getByRole("alert");
  await expect.element(refusal).toHaveTextContent(message);
  expect(router.state.location.pathname).toBe("/");
  await refusal.click();
  expect(router.state.location.pathname).toBe("/");
});

it("shows failure and stall details over the card and still opens the task from the note", async () => {
  const failure = "The required check lint failed on the pinned commit";
  expect(await tooltipText(page.getByText(failure, { exact: true }))).toBe(failure);
  const waiting = page.elementLocator(cardOf(/^Retry salvage/u));
  const note = waiting.getByText("Waiting for approval", { exact: true });
  expect(await tooltipText(note)).toBe("implement: Waiting for approval");
  await note.click();
  await expect.poll(() => router.state.location.pathname).toBe("/projects/board-test-repo/tasks/7");
});

it("shows a card's menu button on hover or focus and while its menu is open", async () => {
  const opacity = () => getComputedStyle(actions(12).element()).opacity;
  await userEvent.hover(page.getByRole("heading", { level: 1 }));
  await expect.poll(opacity).toBe("0");
  await userEvent.hover(page.elementLocator(cardOf(/^Document the cycle budget/u)));
  await expect.poll(opacity).toBe("1");
  await userEvent.unhover(page.elementLocator(cardOf(/^Document the cycle budget/u)));
  await expect.poll(opacity).toBe("0");
  actions(12).element().focus();
  await expect.poll(opacity).toBe("1");
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByRole("menu")).toBeVisible();
  // Focus moves into the menu after it shows, so it leaves the card and its button.
  await expect.poll(() => actions(12).element().matches(":focus-within, :hover")).toBe(false);
  await expect.poll(opacity).toBe("1");
});

it("shows the number and kind, a title clamped to two lines, and only labels the lane does not name", async () => {
  const card = cardOf(/^Reader restore test/u);
  expect(card.textContent).toContain("#15");
  await expect
    .element(page.elementLocator(card).getByRole("link", { name: "Issue #15, open", exact: true }))
    .toBeInTheDocument();

  const title = page.getByText(/^Reader restore test/u).element();
  const lineHeight = Number.parseFloat(getComputedStyle(title).lineHeight);
  expect(getComputedStyle(title).webkitLineClamp).toBe("2");
  expect(title.scrollHeight).toBeGreaterThan(title.clientHeight);
  expect(title.getBoundingClientRect().height).toBeLessThanOrEqual(2 * lineHeight + 1);

  const labels = (element: HTMLElement) =>
    [...element.querySelectorAll("[data-slot=badge]")].map((badge) => badge.textContent);
  expect(labels(card)).toEqual(["bug", "priority", "ci", "+1"]);
  expect(await tooltipText(page.elementLocator(card).getByText("+1", { exact: true }))).toBe(
    "flaky",
  );
  expect(labels(cardOf(/^Document the cycle budget/u))).toEqual(["docs"]);
});

/** Returns the animation of the state mark at the start of a Run line: a running mark's tiles, or the dot. */
const markAnimation = (row: HTMLElement) => {
  const mark = row.querySelector("[data-slot=state-mark]");
  if (mark === null) throw new Error("No state mark on the Run line");
  return getComputedStyle(mark.querySelector("rect") ?? mark).animationName;
};

it("times a running Run from its current Attempt, on one line with the running mark", async () => {
  const running = cardOf(/^Redesign the Board/u);
  expect(running.textContent).toContain("#9#31");
  await expect
    .element(
      page
        .elementLocator(running)
        .getByRole("link", { name: "Pull request #31, open", exact: true }),
    )
    .toBeInTheDocument();
  const ids = running.querySelector("p");
  expect(ids?.getBoundingClientRect().height).toBeLessThanOrEqual(
    Number.parseFloat(getComputedStyle(ids ?? running).lineHeight) + 1,
  );
  const row = runLine(running, "Running");
  expect(row.textContent).toBe("implementRunning6mdeveloper");
  const state = page.elementLocator(running).getByText("Running", { exact: true }).element();
  expect(row.getBoundingClientRect().height).toBeLessThanOrEqual(
    Number.parseFloat(getComputedStyle(state).lineHeight) + 1,
  );
  expect(markAnimation(row)).toBe("usine-mark-running");
  const startedAt = runOf("run-redesign").attempts[1]?.startedAt ?? "";
  const time = row.querySelector("time");
  expect(time?.dateTime).toBe(startedAt);
  const tooltip = await tooltipText(page.elementLocator(row).getByText("6m", { exact: true }));
  expect(tooltip).toBe(`Running since ${timestampLabel(startedAt)}`);
  expect(tooltip).toMatch(/^Running since \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/u);
  // Earlier Attempts and their failures are shown only in the Run drawer.
  expect(running.textContent).not.toContain("Attempt");
  expect(running.textContent).not.toContain("The Worker restarted");
});

it("times a waiting Run from its opening and a failed one from its failure, with a still mark", async () => {
  const waiting = runLine(cardOf(/^Retry salvage/u), "Waiting");
  expect(waiting.textContent).toBe("implementWaiting3mdeveloper");
  expect(markAnimation(waiting)).toBe("none");
  const openedAt = runOf("run-salvage").openedAt;
  expect(waiting.querySelector("time")?.dateTime).toBe(openedAt);

  const failed = runLine(cardOf(/^Pin GitHub Actions/u), "Failed");
  expect(failed.textContent).toBe("reviewFailed1hreviewer");
  expect(markAnimation(failed)).toBe("none");
  const endedAt = runOf("run-pinned").attempts[0]?.endedAt ?? "";
  expect(failed.querySelector("time")?.dateTime).toBe(endedAt);
});

it("shows a card whose running Run's Loop removed its lane label in that lane, counted, with its Run line", async () => {
  overview = boardOverviewReviewing();
  await commands.boardResponses(JSON.stringify(Schema.encodeSync(FactoryOverview)(overview)), 200);
  flushSync(() => seedViews(queryClient, overview));
  const review = lane("Review");
  await expect.element(review.getByRole("heading", { name: "Review 2" })).toBeVisible();
  const card = cardOf(/^Keep a running card/u);
  expect(review.element().contains(card)).toBe(true);
  // The Pull requests lane, which routes by state only, still has its two cards.
  await expect
    .element(lane("Pull requests").getByRole("heading", { name: "Pull requests 2" }))
    .toBeVisible();
  expect(lane("Pull requests").element().contains(card)).toBe(false);
  await expect.element(page.getByText("8 lanes, 12 items", { exact: true })).toBeVisible();
  const row = runLine(card, "Running");
  expect(row.textContent).toBe("reviewRunning2mreviewer");
  expect(markAnimation(row)).toBe("usine-mark-running");
  // The card shows the pull request's current labels.
  expect([...card.querySelectorAll("[data-slot=badge]")].map((badge) => badge.textContent)).toEqual(
    ["ci"],
  );
});

it("forwards a middle-click on the card body to the task link without leaving the board", async () => {
  const card = page.elementLocator(cardOf(/^Retry salvage/u));
  const link = card.getByRole("link", { name: /^Retry salvage/u }).element();
  const buttons: number[] = [];
  host.addEventListener("click", (event) => {
    if (event.target !== link || event.defaultPrevented) return;
    event.preventDefault();
    buttons.push(event.button);
  });
  await card.getByText("Waiting for approval", { exact: true }).click({ button: "middle" });
  expect(buttons).toEqual([1]);
  expect(router.state.location.pathname).toBe("/");
});

it("opens the Task page from anywhere on the card body, with or without a Run", async () => {
  await userEvent.click(page.elementLocator(cardOf(/^Retry salvage/u)), {
    position: { x: 24, y: 70 },
  });
  await expect.poll(() => router.state.location.pathname).toBe("/projects/board-test-repo/tasks/7");
  expect(opened).toEqual([]);
  await userEvent.click(page.elementLocator(cardOf(/^Document the cycle budget/u)), {
    position: { x: 24, y: 40 },
  });
  await expect
    .poll(() => router.state.location.pathname)
    .toBe("/projects/board-test-repo/tasks/12");
  // A Task with an issue and its pull request opens at the issue's number.
  await userEvent.click(page.elementLocator(cardOf(/^Redesign the Board columns/u)));
  await expect.poll(() => router.state.location.pathname).toBe("/projects/board-test-repo/tasks/9");
});

const runAgainBody = (result: RunAgainResult) =>
  JSON.stringify(Schema.encodeSync(RunAgainResult)(result));

const runDroppedAgain = async () => {
  const run = runOf("run-dropped");
  const detail = RunDetailView.make({
    run: RunView.make({
      item: rawItemRef(run.itemKey),
      ...run,
      task: "Work on #18.",
      resultMessage: null,
      attempts: run.attempts.map((attempt) =>
        AttemptView.make({ ...attempt, task: AttemptTask.make("Work on #18.") }),
      ),
    }),
    agentDefinitionChanged: false,
    eventDedupKey: "run-dropped",
    eventPayload: {},
    transcript: [],
    sessionState: [],
    earlierTranscript: [],
  });
  await commands.delayRunAgain(JSON.stringify(Schema.encodeSync(RunDetailView)(detail)));
  await actions(18).click();
  await page.getByRole("menuitem", { name: /^Run again/u }).click();
};

it("runs a Task's canceled Run again from the card menu, says so on the card, and opens the new Run", async () => {
  const card = page.elementLocator(cardOf(/^Cache the label catalog/u));
  await runDroppedAgain();
  await expect.element(card.getByText(runAgainProgress, { exact: true })).toBeVisible();
  // While the request is in flight, the menu offers no action that a second click could send.
  await actions(18).click();
  expect((await menuContents()).items).toEqual(["Open #18 on GitHub", "Run history", "Move to"]);
  await userEvent.keyboard("{Escape}");
  const sent = await commands.releaseRunAgain(
    200,
    runAgainBody(
      Claimed.make({ eventId: EventId.make("run-again-event"), runId: RunId.make("run-again") }),
    ),
  );
  expect(sent).toEqual({
    path: "/api/runs/run-dropped/run-again",
    body: { task: "Work on #18.", agent: "developer" },
  });
  await expect.poll(() => opened).toEqual(["run-again"]);
  await expect.element(card.getByText(runAgainProgress, { exact: true })).not.toBeInTheDocument();
});

it("keeps a card's Run again through a move to another lane and opens the new Run", async () => {
  await runDroppedAgain();
  await actions(18).click();
  await page.getByRole("menuitem", { name: "Move to" }).click();
  await page.getByRole("menuitem", { name: "In progress", exact: true }).click();
  await expect.element(page.getByRole("menu")).not.toBeInTheDocument();
  // The card remounts in its new lane, still waiting for the response.
  await expect.element(lane("In progress").getByText(/^Cache the label catalog/u)).toBeVisible();
  const moved = page.elementLocator(cardOf(/^Cache the label catalog/u));
  await expect.element(moved.getByText(runAgainProgress, { exact: true })).toBeVisible();
  // The remounted card does not offer Run again before the response arrives.
  await actions(18).click();
  expect((await menuContents()).items).not.toContain("Run againimplement");
  await userEvent.keyboard("{Escape}");
  await commands.releaseRunAgain(
    200,
    runAgainBody(
      Claimed.make({ eventId: EventId.make("run-again-event"), runId: RunId.make("run-again") }),
    ),
  );
  await expect.poll(() => opened).toEqual(["run-again"]);
  await expect.element(moved.getByText(runAgainProgress, { exact: true })).not.toBeInTheDocument();
});

// Catches a new Run that covers what the operator opened while the server prepared it.
it.each([
  ["the drawer of another Run", "/?run=run-other", []],
  ["the drawer of the Run it repeats", "/?run=run-dropped", ["run-again"]],
  ["another page", "/elsewhere", []],
] as const)(
  "answers a card's Run again after the operator opened %s",
  async (_, place, expected) => {
    await runDroppedAgain();
    router.history.push(place);
    await expect.poll(() => router.state.resolvedLocation?.href).toBe(place);
    await commands.releaseRunAgain(
      200,
      runAgainBody(
        Claimed.make({ eventId: EventId.make("run-again-event"), runId: RunId.make("run-again") }),
      ),
    );
    const card = page.elementLocator(cardOf(/^Cache the label catalog/u));
    await expect.element(card.getByText(runAgainProgress, { exact: true })).not.toBeInTheDocument();
    expect(opened).toEqual(expected);
  },
);

// Catches a new Run that stays closed because a drawer was open beside the board all along.
it("opens the new Run in place of the drawer that was open when the operator asked for it", async () => {
  router.history.push("/?run=run-other");
  await expect.poll(() => router.state.resolvedLocation?.href).toBe("/?run=run-other");
  await runDroppedAgain();
  await commands.releaseRunAgain(
    200,
    runAgainBody(
      Claimed.make({ eventId: EventId.make("run-again-event"), runId: RunId.make("run-again") }),
    ),
  );
  await expect.poll(() => opened).toEqual(["run-again"]);
});

it("says on the card why Run again opened no Run: a refusal, then a used-up cycle budget", async () => {
  const card = page.elementLocator(cardOf(/^Cache the label catalog/u));
  const refusal =
    "Run run-dropped can't run again while run run-newer of loop merge-base is open on the same item. Cancel run run-newer, or try again after it closes.";
  await runDroppedAgain();
  await commands.releaseRunAgain(
    409,
    JSON.stringify({
      code: "run.retry_blocked",
      data: { runId: "run-dropped", openRunId: "run-newer", openLoop: "merge-base" },
      message: refusal,
    }),
  );
  await expect.element(card.getByText(refusal, { exact: true })).toBeVisible();

  const dropped = runOf("run-dropped");
  await runDroppedAgain();
  await commands.releaseRunAgain(
    200,
    runAgainBody(
      CycleBlocked.make({
        eventId: EventId.make("run-again-event"),
        ask: CycleBudgetAsk.make({
          id: CycleBudgetAskId.make("exhausted"),
          itemKey: dropped.itemKey,
          repository: dropped.repository,
          loop: dropped.loop,
          limit: CycleLimit.make(1),
          counts: [
            LoopCycleCount.make({
              loop: dropped.loop,
              admitted: CycleCount.make(1),
              completed: CycleCount.make(1),
            }),
          ],
        }),
      }),
    ),
  );
  await expect.element(card.getByText(runAgainBlocked, { exact: true })).toBeVisible();
  await expect.element(card.getByText(refusal, { exact: true })).not.toBeInTheDocument();
  expect(opened).toEqual([]);
});

it("moves the card through its menu without opening the task", async () => {
  await actions(7).click();
  expect(opened).toEqual([]);
  expect(await menuContents()).toEqual({
    items: ["Open #7 on GitHub", "Open run", "Approve", "Cancel run", "Move to"],
    separators: 3,
  });
  await expect
    .element(page.getByRole("menuitem", { name: "Open Issue #7, open on GitHub" }))
    .toHaveAttribute("href", "https://github.com/board-test/repo/issues/7");
  expect(page.getByRole("menu").element().querySelector("[aria-disabled=true]")).toBeNull();

  await page.getByRole("menuitem", { name: "Move to" }).click();
  const destinations = page.getByRole("menu").last().getByRole("menuitem");
  await expect
    .poll(() => destinations.elements().map((item) => item.textContent))
    .toEqual(["Backlog", "In progress", "Review", "Merge"]);
  await page.getByRole("menuitem", { name: "In progress", exact: true }).click();
  await expect.element(page.getByRole("menu")).not.toBeInTheDocument();
  await expect.element(lane("In progress").getByText(/^Retry salvage/u)).toBeVisible();
  await expect
    .element(lane("In progress").getByRole("status"))
    .toMatchTextContent("Saved on GitHub");
  await expect.element(lane("Ready").getByText(/^Retry salvage/u)).not.toBeInTheDocument();
  expect(router.state.location.pathname).toBe("/");
});

it("offers no Merge on a card of an open pull request, in its body or its menu", async () => {
  const card = cardOf(/^Pin the Node version/u);
  expect(
    page
      .elementLocator(card)
      .getByRole("button", { name: /^Merge/u })
      .elements(),
  ).toEqual([]);
  await page.getByRole("button", { name: "Actions for pull request #44", exact: true }).click();
  const { items } = await menuContents();
  expect(items.filter((item) => item.startsWith("Merge"))).toEqual([]);
});

it("tints only the column a keyboard drag is over", async () => {
  const card = cardOf(/^Retry salvage/u);
  card.focus();
  await userEvent.keyboard(" ");
  await userEvent.keyboard("{ArrowRight}");
  const tinted = () =>
    ["Backlog", "Ready", "In progress", "Review", "Merge", "Pull requests"].filter((name) =>
      lane(name).element().classList.contains("bg-muted/40"),
    );
  await expect.poll(tinted).toEqual(["In progress"]);
  await userEvent.keyboard("{Escape}");
  await expect.poll(tinted).toEqual([]);
});

it("keeps board links available while hiding the moves and runs that the server refuses", async () => {
  const denied = refused(
    Message.make({
      code: MessageCode.make("access.denied"),
      data: { needs: "operate", project: "board-test-repo" },
      message: "You need the operate permission on board-test-repo.",
    }),
  );
  const refuseRun = (run: RunSummaryView) =>
    RunSummaryView.make({ ...run, can: Record.map(run.can, () => denied) });
  const viewer = changeTasks(boardOverview(), (task) =>
    BoardTaskView.make({
      ...task,
      run: task.run === null ? null : refuseRun(task.run),
      runContext: task.runContext.map(refuseRun),
      can: { move: denied },
    }),
  );
  flushSync(() => seedViews(queryClient, viewer));
  await expect
    .element(page.getByRole("button", { name: "Retry", exact: true }))
    .not.toBeInTheDocument();
  await actions(18).click();
  const menu = page.getByRole("menu");
  await expect
    .element(menu.getByRole("menuitem", { name: "Retry", exact: true }))
    .not.toBeInTheDocument();
  await expect
    .element(menu.getByRole("menuitem", { name: "Move to", exact: true }))
    .not.toBeInTheDocument();
  await expect.element(menu.getByRole("menuitem", { name: /Run again/u })).not.toBeInTheDocument();
  await expect
    .element(menu.getByRole("menuitem", { name: "Run history", exact: true }))
    .toBeVisible();
});

// Catches a menu that acts on the Run on another Item that opened the card's issue.
it("opens the Run that opened the issue from the card menu, and offers no action on it", async () => {
  const showOpener = (state: "Failed" | "Running") => {
    const changed = changeTasks(boardOverview(), (task) => {
      if (task.number !== 18 || task.run === null) return task;
      const opener = RunSummaryView.make({
        ...task.run,
        itemKey: ItemKey.make("github:board/test-repo:10"),
        state: runState(state),
        failureUnresolved: state === "Failed",
        can: runCan({ retry: true, resolveFailure: true, cancel: true, runAgain: true }),
      });
      return BoardTaskView.make({ ...task, run: opener, runContext: [], runCount: 1 });
    });
    flushSync(() => seedViews(queryClient, changed));
  };
  showOpener("Failed");
  await actions(18).click();
  expect((await menuContents()).items).toEqual(["Open #18 on GitHub", "Run history", "Move to"]);
  await userEvent.keyboard("{Escape}");
  showOpener("Running");
  await actions(18).click();
  expect((await menuContents()).items).toEqual(["Open #18 on GitHub", "Open run", "Move to"]);
});

it("loads older runs only when Run history opens and opens the selected run", async () => {
  const task = overview.projects
    .flatMap(({ board }) => board.lanes.flatMap(({ items }) => items))
    .find(({ number }) => number === 18);
  if (task?.run === null || task === undefined) throw new Error("Missing canceled task");
  const latest = RunSummaryView.make({ ...task.run, attempts: [] });
  const older = RunSummaryView.make({
    ...latest,
    id: RunId.make("older-implementation"),
    loop: LoopName.make("older-loop"),
  });
  const [first, ...rest] = task.items.map((item) =>
    TaskItemView.make({ ...item, labels: [], conflicting: false }),
  );
  if (first === undefined) throw new Error("Missing task item");
  const detail = taskView({
    repository: task.repository,
    number: task.number,
    title: task.title,
    current: task.itemKey,
    lane: TaskLaneView.make({
      id: BoardLaneId.make("fallback:unmapped"),
      name: LaneName.make("Done"),
    }),
    needsYou: false,
    items: [first, ...rest],
    runs: [latest, older],
    comments: [],
  });
  await commands.boardRunHistoryResponse(JSON.stringify(Schema.encodeSync(TaskView)(detail)));
  await actions(18).click();
  expect(await commands.boardRunHistoryRequests()).toEqual([]);
  await page.getByRole("menuitem", { name: "Run history", exact: true }).hover();
  const historical = page.getByRole("menuitem", { name: /older-loop/u });
  await expect.element(historical).toBeVisible();
  expect(await commands.boardRunHistoryRequests()).toEqual([
    "/api/views/tasks/board-test/repo/18/history",
  ]);
  await historical.click();
  expect(opened).toEqual([older.id]);
});
