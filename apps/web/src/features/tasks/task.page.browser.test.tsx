// @module-tag timing
import { LaneName } from "@usine/core/project";
import { CommitSha, RepositoryName } from "@usine/core/repository";
import { ItemRef, PullRequestNumber, sourceItemKey } from "@usine/core/item";
import { PluginName, StreamName } from "@usine/core/plugin";
import { ProjectView, ReadyOverview } from "@usine/api/overview";
import { BoardTaskView, BoardView, TaskOpeningView } from "@usine/api/board";
import { RunSummaryView } from "@usine/api/run";
import { refused } from "@usine/core/can";
import { Message, MessageCode } from "@usine/core/message";
import {
  ItemEntryCursor,
  TaskItemView,
  TaskPullRequestState,
  TaskRunLaneView,
  TaskView,
} from "@usine/api/task";
import { Array as EffectArray, Option } from "effect";
import { flushSync } from "react-dom";
import { expect, it } from "vitest";
import { page, userEvent } from "vitest/browser";
import { tooltipText } from "~/lib/testing/tooltip";
import { taskUsageOf } from "~/lib/projects/fixture";
import { taskQuery } from "~/lib/tasks/queries";
import { overviewQuery } from "~/lib/overview";
import { navigationView, taskPageView } from "~/lib/testing/views";
import {
  fullTask,
  namesakeTask,
  quietTask,
  taskOverview,
  taskRepository,
} from "~/lib/tasks/fixture";
import {
  app,
  attemptId,
  fake,
  history,
  itemEntry,
  mount,
  prHead,
  setupTaskPage,
  storeFailed,
  taskWithChanges,
} from "./task.page.fixture";

setupTaskPage();

const openButton = (loop: string) =>
  page.getByRole("button", { name: `Open the ${loop} run`, exact: true });
/** The History item of the `nth` newest Run of `loop`; a round's item has a heading, a Run's has none. */
const stepOf = (loop: string, nth = 0) =>
  history()
    .getByRole("listitem")
    .filter({ has: openButton(loop), hasNot: page.getByRole("heading") })
    .nth(nth);
const stageOf = (heading: string) =>
  history()
    .getByRole("listitem")
    .filter({ has: page.getByRole("heading", { name: heading, exact: true }) });
const runsOf = (stage: ReturnType<typeof stageOf>) =>
  stage
    .getByRole("button", { name: /^Open the .+ run$/u })
    .elements()
    .map((button) => button.textContent);
const pullRequestsSection = async () => {
  await page.getByRole("tab", { name: /^Files/u }).click();
  return page.getByRole("region", { name: /^Pull requests/u });
};
const menuItems = async () => {
  const menu = page.getByRole("menu");
  await expect.element(menu).toBeVisible();
  return menu
    .getByRole("menuitem")
    .elements()
    .map((item) => item.textContent);
};
/** Closes the open menu, and waits for its closing animation so that `menuItems` can't read it again. */
const closeMenu = async () => {
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("menu")).not.toBeInTheDocument();
};

it("names the originating issue in the breadcrumb for a secondary repository in other casing", async () => {
  fake.overview = ReadyOverview.make({
    ...taskOverview(),
    projects: taskOverview().projects.map((project) =>
      ProjectView.make({
        ...project,
        repository: RepositoryName.make("basaltbytes/primary"),
        repositories: [
          RepositoryName.make("basaltbytes/primary"),
          RepositoryName.make("Basaltbytes/Usine"),
        ],
      }),
    ),
  });
  app.queryClient.setQueryData(overviewQuery().queryKey, navigationView(fake.overview));

  await mount(40, 390, RepositoryName.make("basaltbytes/usine"));

  await expect
    .element(page.getByRole("navigation", { name: "breadcrumb" }))
    .toMatchTextContent("Issue #40");
  await expect.element(page.getByRole("heading", { level: 1 })).toBeVisible();
});

it("heads the page with the originating issue, its current pull request's state, lane, and labels", async () => {
  await mount(40);
  const heading = page.getByRole("heading", { level: 1 });
  await expect.element(heading).toMatchTextContent("Rework the conversation reader");
  const header = page.elementLocator(heading.element().closest("header") ?? document.body);
  await expect
    .element(heading.getByRole("link", { name: "Issue #40, open", exact: true }))
    .toHaveAttribute("href", `https://github.com/${taskRepository}/issues/40`);
  await expect
    .element(header.getByRole("link", { name: "Pull request #41, merged", exact: true }))
    .toBeVisible();
  await expect
    .element(header.getByRole("link", { name: "Pull request #42, open", exact: true }))
    .toBeVisible();
  await expect.element(page.getByText("In review", { exact: true })).toBeVisible();
  // The lane's own label is not shown, as on the card.
  await expect.element(page.getByText("ui", { exact: true })).toBeVisible();
  await expect.element(page.getByText("Needs attention", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Move pull request #42 to another lane" }).click();
  expect(await menuItems()).toEqual(["Backlog", "Ready"]);
  await page.getByRole("menuitem", { name: "Ready", exact: true }).click();
  await expect
    .poll(() => fake.sent)
    .toContainEqual({
      method: "POST",
      path: `/api/projects/${taskRepository}/items/42/lane`,
    });
});

it("offers no Move to when the card's move is refused", async () => {
  const denied = refused(
    Message.make({
      code: MessageCode.make("access.denied"),
      data: { needs: "operate", project: "usine" },
      message: "You need the operate permission on usine.",
    }),
  );
  fake.overview = ReadyOverview.make({
    ...taskOverview(),
    projects: taskOverview().projects.map((project) =>
      ProjectView.make({
        ...project,
        board: BoardView.make({
          ...project.board,
          lanes: project.board.lanes.map((lane) => ({
            ...lane,
            items: lane.items.map((card) => BoardTaskView.make({ ...card, can: { move: denied } })),
          })),
        }),
      }),
    ),
  });
  app.queryClient.setQueryData(overviewQuery().queryKey, navigationView(fake.overview));

  await mount(40);
  await expect.element(page.getByRole("heading", { level: 1 })).toBeVisible();
  await expect.element(page.getByText("In review", { exact: true })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Move pull request #42 to another lane" }))
    .not.toBeInTheDocument();
});

it("lists every Run newest first in the History, each opening its Run with why it ended", async () => {
  await mount(40);
  await expect
    .element(history().getByRole("heading", { name: /^History/u }))
    .toMatchTextContent("6");
  // A finished Run's verdict is the name of its mark; an open Run also shows it as text.
  const verdicts = () =>
    [...history().element().querySelectorAll('[data-slot="run-verdict-mark"]')].map((mark) =>
      mark.getAttribute("aria-label"),
    );
  await expect
    .poll(verdicts)
    .toEqual(["Waiting for approval", "Running", "Canceled", "Done", "Failed", "Done"]);
  await expect.element(stepOf("start-dev")).toMatchTextContent("Agent failure");
  await expect
    .element(stepOf("start-dev"))
    .toMatchTextContent("The required check lint failed again");
  await expect
    .element(stepOf("start-dev").getByRole("link", { name: "Issue #40, open", exact: true }))
    .toBeInTheDocument();
  await expect
    .element(stepOf("review-pr").getByRole("link", { name: "Pull request #41, merged" }))
    .toHaveAttribute("href", `https://github.com/${taskRepository}/pull/41`);
  await expect.element(stepOf("review-pr")).toMatchTextContent("reviewer");
  await expect.element(stepOf("review-pr")).toMatchTextContent("Approved by PhilDL");
  await expect.element(stepOf("review-pr")).toMatchTextContent("from the UI");
  await expect.element(stepOf("fix-ci", 1)).toMatchTextContent("Run again by PhilDL");
  // Two Attempts of 30 minutes each.
  await expect.element(stepOf("start-dev")).toMatchTextContent("1 h");
  expect(stepOf("start-dev").element().querySelector("time")?.dateTime).toBe(
    "2026-10-03T09:00:00.000Z",
  );
  // The short ID links to the earlier Run's page.
  await expect
    .element(stepOf("fix-ci", 1).getByRole("link", { name: "run-canc", exact: true }))
    .toHaveAttribute("href", "/projects/basaltbytes-usine/runs/run-canceled");
  // The loop's name opens the Run over the Task instead of leaving for the Run page.
  await stepOf("start-dev").getByRole("button", { name: "Open the start-dev run" }).click();
  await expect.poll(() => app.router.state.location.search).toMatchObject({ run: "run-dev" });
  expect(app.router.state.location.pathname).toBe("/projects/basaltbytes-usine/tasks/40");
});

it("names the item of the Run that opened the Task's issue in the History, without a pull request", async () => {
  const opener = fullTask().runs.find(({ id }) => id === "run-review");
  if (opener === undefined) throw new Error("The task fixture has no review Run");
  const item = ItemRef.make({
    key: sourceItemKey(PluginName.make("sentry"), ["basaltbytes", "7909215722"]),
    source: PluginName.make("sentry"),
    stream: StreamName.make("sentry.issue"),
    label: "CORE-M Error: write conflict",
    url: Option.some(new URL("https://basaltbytes.sentry.io/issues/7909215722/")),
  });
  fake.tasks.set(
    "12",
    TaskView.make({
      ...quietTask(),
      runs: [RunSummaryView.make({ ...opener, itemKey: item.key })],
      runsTotal: 1,
      openings: [TaskOpeningView.make({ runId: opener.id, item, usage: taskUsageOf([opener]) })],
    }),
  );
  await mount(12);
  const step = stepOf("review-pr");
  await expect
    .element(step.getByRole("link", { name: "CORE-M Error: write conflict", exact: true }))
    .toHaveAttribute("href", "https://basaltbytes.sentry.io/issues/7909215722/");
  expect(step.getByRole("link").elements()).toHaveLength(1);
});

it("offers only the actions that apply to each Run, and never a disabled button", async () => {
  await mount(40);
  await expect.element(stepOf("fix-ci").getByRole("button", { name: "Approve" })).toBeVisible();
  await stepOf("fix-ci")
    .getByRole("button", { name: /^Actions for/u })
    .click();
  expect(await menuItems()).toEqual(["Cancel run"]);
  await closeMenu();

  await expect.element(stepOf("start-dev").getByRole("button", { name: "Retry" })).toBeVisible();
  await stepOf("start-dev")
    .getByRole("button", { name: /^Actions for/u })
    .click();
  expect(await menuItems()).toEqual(["Edit and retry", "Mark resolved"]);
  await closeMenu();

  await stepOf("plan")
    .getByRole("button", { name: /^Actions for/u })
    .click();
  expect(await menuItems()).toEqual(["Run again", "Edit and run again"]);
  expect(history().element().querySelectorAll("button:disabled")).toHaveLength(0);
  await page.getByRole("menuitem", { name: "Edit and run again" }).click();
  const form = page.getByRole("form", { name: "Edit and run again" });
  await expect.element(form).toBeVisible();
  // The task has run summaries only, so the form reads the saved task from the run's detail.
  await expect.element(form.getByRole("textbox")).toHaveValue("Saved task of plan");

  await stepOf("fix-ci").getByRole("button", { name: "Approve" }).click();
  await expect
    .poll(() => fake.sent)
    .toContainEqual({ method: "POST", path: "/api/runs/run-approve/approve" });
});

const primaryRepository = RepositoryName.make("basaltbytes/primary");
// Catches a new Run that opens over the same number of another repository, whose Task has the same
// path, and one that stays closed on the Task that asked for it, also under another address of it.
it.each([
  {
    name: "stays closed over the Task of another repository",
    repositories: [taskRepository, primaryRepository],
    search: { repository: primaryRepository },
    title: "Rotate the signing keys",
    opens: false,
  },
  {
    name: "opens over the Task that asked for it",
    repositories: [taskRepository, primaryRepository],
    search: { repository: taskRepository },
    title: "Rework the conversation reader",
    opens: true,
  },
  {
    name: "opens over the same Task when its address names no repository",
    repositories: [taskRepository],
    search: {},
    title: "Rework the conversation reader",
    opens: true,
  },
  {
    name: "opens over the same Task when its address has other casing",
    repositories: [taskRepository, primaryRepository],
    search: { repository: RepositoryName.make("BasaltBytes/USINE") },
    title: "Rework the conversation reader",
    opens: true,
  },
])("a late new Run $name", async ({ repositories, search, title, opens }) => {
  fake.overview = ReadyOverview.make({
    ...taskOverview(),
    projects: taskOverview().projects.map((project) =>
      ProjectView.make({ ...project, repositories }),
    ),
  });
  app.queryClient.setQueryData(overviewQuery().queryKey, navigationView(fake.overview));
  fake.otherTasks = [namesakeTask(primaryRepository)];
  let answer = () => {};
  fake.runAgainDelay = new Promise((resolve) => {
    answer = resolve;
  });
  await mount(40);
  await app.router.navigate({ to: ".", search: { repository: taskRepository } });
  await stepOf("plan")
    .getByRole("button", { name: /^Actions for/u })
    .click();
  await page.getByRole("menuitem", { name: "Run again", exact: true }).click();
  await expect
    .poll(() => fake.sent)
    .toContainEqual({ method: "POST", path: "/api/runs/run-plan/run-again" });
  const { pathname } = app.router.state.location;
  await app.router.navigate({ to: ".", search });
  expect(app.router.state.location.pathname).toBe(pathname);
  expect(app.router.state.location.search.repository).toBe(search.repository);
  const heading = page.getByRole("heading", { level: 1 });
  await expect.element(heading).toMatchTextContent(title);

  answer();
  await expect.poll(() => app.queryClient.isMutating()).toBe(0);
  const newRun = page.getByRole("dialog").filter({ hasText: "Run run-new of plan" });
  if (opens) await expect.element(newRun).toBeVisible();
  else {
    expect(app.router.state.location.search.run).toBeUndefined();
    await expect.element(newRun).not.toBeInTheDocument();
    await expect.element(heading).toMatchTextContent(title);
  }
});

it("links each Run to the comments it posted, and lists the pull requests with their state under Files", async () => {
  await mount(40);
  // The Result tab opens first, on the newest pull request and its description.
  await expect
    .element(page.getByRole("tab", { name: "Result" }))
    .toHaveAttribute("aria-selected", "true");
  await expect.element(page.getByText("Description of #42", { exact: true })).toBeVisible();
  await expect
    .element(stepOf("review-pr").getByRole("link", { name: /^Review/u }))
    .toHaveAttribute("href", `https://github.com/${taskRepository}/pull/41#pullrequestreview-7`);
  await expect
    .element(stepOf("plan").getByRole("link", { name: /^Comment/u }))
    .toHaveAttribute("href", `https://github.com/${taskRepository}/issues/40#issuecomment-1`);
  // A Run that posted nothing has no such link.
  await expect
    .element(stepOf("start-dev").getByRole("link", { name: /^(Comment|Review)/u }))
    .not.toBeInTheDocument();

  const pullRequests = await pullRequestsSection();
  await expect
    .element(pullRequests.getByRole("row").nth(0))
    .toMatchTextContent("Plan the reader rework");
  const merged = pullRequests
    .getByRole("row")
    .nth(0)
    .getByRole("img", { name: "Pull request #41, merged", exact: true });
  expect(await tooltipText(merged)).toBe("Pull request #41, merged");
  const link = pullRequests.getByRole("link", { name: /Plan the reader rework/u }).element();
  const destinations: string[] = [];
  link.addEventListener("click", (event) => {
    event.preventDefault();
    if (link instanceof HTMLAnchorElement) destinations.push(link.href);
  });
  await merged.click();
  expect(destinations).toEqual([`https://github.com/${taskRepository}/pull/41`]);
  await expect
    .element(pullRequests.getByRole("row").nth(2))
    .toMatchTextContent("Conflicts with base");
  await expect
    .element(
      pullRequests
        .getByRole("row")
        .nth(2)
        .getByRole("img", { name: "Pull request #42, open", exact: true }),
    )
    .toBeInTheDocument();
});

it("shows the first paragraph of a Run's result, its named outcome, and the rest behind Details", async () => {
  fake.results.set(
    "run-plan",
    "[usine:outcome passed]\nPlanned the rework in three steps.\n\nThe second step moves the parser.",
  );
  await mount(40);
  const plan = stepOf("plan");
  await expect.element(plan.getByText("Planned the rework in three steps.")).toBeVisible();
  await expect.element(plan.getByText("Passed", { exact: true })).toBeVisible();
  await expect.element(plan.getByText("usine:outcome", { exact: false })).not.toBeInTheDocument();
  await expect.element(plan.getByText("The second step moves the parser.")).not.toBeInTheDocument();
  await plan.getByRole("button", { name: "Details", exact: true }).click();
  await expect.element(plan.getByText("The second step moves the parser.")).toBeVisible();
  await plan.getByRole("button", { name: "Hide details", exact: true }).click();
  await expect.element(plan.getByText("The second step moves the parser.")).not.toBeInTheDocument();
  // A Run without a result message has nothing to unfold.
  await expect
    .element(stepOf("review-pr").getByRole("button", { name: "Details", exact: true }))
    .not.toBeInTheDocument();
});

it("groups the Runs by the lane they were triggered from, and counts a lane the Task came back to", async () => {
  const task = fullTask();
  const laneOf = new Map<string, string | null>([
    ["fix-ci", "In progress"],
    ["review-pr", "Review"],
    ["start-dev", "In progress"],
    ["plan", null],
  ]);
  fake.tasks.set(
    "40",
    TaskView.make({
      ...task,
      runLanes: task.runs.map(({ id, loop }) =>
        TaskRunLaneView.make({
          runId: id,
          lane: Option.getOrNull(
            Option.map(Option.fromNullishOr(laneOf.get(loop)), (name) => LaneName.make(name)),
          ),
        }),
      ),
    }),
  );
  await mount(40);
  await expect.element(stageOf("In progress · 2nd pass")).toBeVisible();
  // `innerText` is the text on screen, after a `text-transform`.
  expect(
    history().getByRole("heading", { name: "In progress · 2nd pass" }).element(),
  ).toHaveProperty("innerText", "In progress · 2nd pass");
  expect(runsOf(stageOf("In progress · 2nd pass"))).toEqual(["fix-ci", "fix-ci", "fix-ci"]);
  expect(runsOf(stageOf("Review"))).toEqual(["review-pr"]);
  expect(runsOf(stageOf("In progress"))).toEqual(["start-dev"]);
  // A Run triggered from no lane is grouped under its loop.
  expect(runsOf(stageOf("plan"))).toEqual(["plan"]);
});

it("moves to the originating Item's address, and explains an Item off the Board", async () => {
  fake.tasks.set("42", fullTask());
  await mount(42);
  await expect
    .poll(() => app.router.state.location.pathname)
    .toBe("/projects/basaltbytes-usine/tasks/40");
  await expect.element(page.getByRole("heading", { level: 1 })).toBeVisible();

  flushSync(() => app.root.render(null));
  await mount(9999);
  await expect.element(page.getByText("Task not found")).toBeVisible();
});

it("shows pending navigation, then renders the loader's task without a second request", async () => {
  let release = () => {};
  fake.taskDelay = new Promise<void>((resolve) => {
    release = resolve;
  });
  const mounted = mount(40);
  try {
    await expect.element(page.getByText("Loading…", { exact: true })).toBeVisible();
    release();
    await mounted;
    await expect
      .element(page.getByRole("heading", { level: 1 }))
      .toMatchTextContent("Rework the conversation reader");
    expect(fake.taskRequests).toEqual(["40"]);
  } finally {
    release();
    await mounted;
  }
});

it("retries a failed direct link and retains the task during a failed refresh", async () => {
  fake.taskUnavailable = true;
  await mount(40);
  await expect.element(page.getByText(storeFailed, { exact: true })).toBeVisible();
  fake.taskUnavailable = false;
  await page.getByRole("button", { name: "Try again", exact: true }).click();
  await expect
    .element(page.getByRole("heading", { level: 1 }))
    .toMatchTextContent("Rework the conversation reader");
  fake.taskUnavailable = true;
  await app.queryClient.invalidateQueries({
    queryKey: taskQuery(taskRepository, PullRequestNumber.make(40)).queryKey,
  });
  await expect.element(page.getByText("Could not refresh the task")).toBeVisible();
  await expect
    .element(page.getByRole("heading", { level: 1 }))
    .toMatchTextContent("Rework the conversation reader");
  fake.taskUnavailable = false;
  await app.queryClient.invalidateQueries({
    queryKey: taskQuery(taskRepository, PullRequestNumber.make(40)).queryKey,
  });
  await expect.element(page.getByText("Could not refresh the task")).not.toBeInTheDocument();
});

it("rejects an invalid task number before requesting it", async () => {
  await mount("not-a-number");
  await expect.element(page.getByText("Task not found", { exact: true })).toBeVisible();
  expect(fake.taskRequests).toEqual([]);
});

it("shows whole-PR and attempt changes in place and reuses the immutable query", async () => {
  fake.tasks.set("40", taskWithChanges());
  await mount(40);
  expect(fake.fileRequests).toHaveLength(0);
  const pullRequests = await pullRequestsSection();
  await pullRequests.getByText("Changes", { exact: true }).nth(1).click();
  const changes = page.getByRole("region", { name: "Changes for pull request #42", exact: true });
  await expect.element(changes.getByText("Checks: passed")).toBeVisible();
  await expect.element(changes.getByText("Review: approved")).toBeVisible();
  await expect.element(changes.getByText("src/reader.ts", { exact: true })).toBeVisible();
  await expect
    .element(changes.getByText("whole PR change", { exact: false }))
    .not.toBeInTheDocument();
  await changes.getByRole("button", { name: /src\/reader.ts/u }).click();
  await expect.element(changes.getByText("whole PR change", { exact: false })).toBeVisible();
  const changesRow = changes.element().closest("tr");
  expect(changesRow).not.toBeNull();
  if (changesRow !== null) {
    expect(getComputedStyle(changesRow).backgroundColor).toBe("rgba(0, 0, 0, 0)");
  }
  expect(fake.fileRequests).toHaveLength(1);
  await changes.getByRole("combobox", { name: "Compare" }).selectOptions(attemptId);
  await expect.element(changes.getByText("Checks: passed")).not.toBeInTheDocument();
  await expect.element(changes.getByText("Review: approved")).not.toBeInTheDocument();
  await expect
    .element(changes.getByText("GitHub limited this file list.", { exact: false }))
    .toBeVisible();
  await changes.getByRole("button", { name: /src\/reader.ts/u }).click();
  await expect.element(changes.getByText("attempt change", { exact: false })).toBeVisible();
  expect(fake.fileRequests).toHaveLength(2);
  expect(fake.fileRequests[1]).toContain("scope=CommitRangeFiles");
  await changes.getByRole("combobox", { name: "Compare" }).selectOptions("whole");
  await expect.element(changes.getByText("Checks: passed")).toBeVisible();
  await expect.element(changes.getByText("Review: approved")).toBeVisible();
  await expect.element(changes.getByText("src/reader.ts", { exact: true })).toBeVisible();
  expect(fake.fileRequests).toHaveLength(2);
  await pullRequests.getByText("Changes", { exact: true }).nth(1).click();
  await pullRequests.getByText("Changes", { exact: true }).nth(1).click();
  await expect.element(changes.getByText("src/reader.ts", { exact: true })).toBeVisible();
  expect(fake.fileRequests).toHaveLength(2);
  const retargeted = TaskView.make({
    ...taskWithChanges(),
    items: EffectArray.map(taskWithChanges().items, (item) =>
      TaskItemView.make({
        ...item,
        pullRequest:
          item.pullRequest === null
            ? null
            : TaskPullRequestState.make({
                ...item.pullRequest,
                base: CommitSha.make("f".repeat(40)),
              }),
      }),
    ),
  });
  fake.tasks.set("40", retargeted);
  app.queryClient.setQueryData(
    taskQuery(taskRepository, PullRequestNumber.make(40)).queryKey,
    taskPageView(retargeted),
  );
  await expect.poll(() => fake.fileRequests.length).toBe(3);
  expect(fake.fileRequests[2]).toContain("base=" + "f".repeat(40));
  expect(fake.fileRequests[2]).toContain("head=" + prHead);
  const changed = TaskView.make({
    ...taskWithChanges(),
    items: EffectArray.map(taskWithChanges().items, (item) =>
      TaskItemView.make({
        ...item,
        pullRequest:
          item.pullRequest === null
            ? null
            : TaskPullRequestState.make({
                ...item.pullRequest,
                head: CommitSha.make("e".repeat(40)),
              }),
      }),
    ),
  });
  fake.tasks.set("40", changed);
  app.queryClient.setQueryData(
    taskQuery(taskRepository, PullRequestNumber.make(40)).queryKey,
    taskPageView(changed),
  );
  await expect.poll(() => fake.fileRequests.length).toBe(4);
  expect(fake.fileRequests[3]).toContain("head=" + "e".repeat(40));
});

it("shows file marks and patch availability on a phone without widening the task page", async () => {
  fake.changedPath = "src/transcript/reader/really-long-directory/reader-with-a-long-filename.ts";
  fake.tasks.set("40", TaskView.make({ ...taskWithChanges(), attemptChanges: [] }));
  await mount(40, 390);
  await (await pullRequestsSection()).getByText("Changes", { exact: true }).nth(1).click();
  const changes = page.getByRole("region", { name: "Changes for pull request #42", exact: true });
  const path = changes.getByText(fake.changedPath, { exact: true });
  await expect.element(path).toBeVisible();
  expect(getComputedStyle(path.element()).whiteSpace).toBe("normal");
  expect(path.element().scrollWidth).toBeLessThanOrEqual(path.element().clientWidth);
  await expect.element(changes.getByRole("combobox", { name: "Compare" })).not.toBeInTheDocument();
  await expect
    .element(changes.getByText("No attempt commits recorded for this pull request"))
    .toBeVisible();
  await expect
    .element(changes.getByText("pushed no new commits", { exact: false }))
    .not.toBeInTheDocument();
  await expect.element(changes.getByText("Whole pull request", { exact: true })).toBeVisible();
  await expect.element(changes.getByText("test", { exact: true })).toBeVisible();
  await expect.element(changes.getByText("generated", { exact: true })).toBeVisible();
  await changes.getByRole("button", { name: /pnpm-lock.yaml/u }).click();
  await expect.element(changes.getByText("No diff available for this file.")).toBeVisible();
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);
});

it("keeps errors local with retry and shows an empty commit comparison", async () => {
  fake.tasks.set("40", taskWithChanges());
  fake.fileFailure = true;
  await mount(40);
  await (await pullRequestsSection()).getByText("Changes", { exact: true }).nth(1).click();
  const changes = page.getByRole("region", { name: "Changes for pull request #42", exact: true });
  await expect.element(changes.getByText("Could not load changes", { exact: true })).toBeVisible();
  fake.fileFailure = false;
  fake.emptyFiles = true;
  await changes.getByRole("button", { name: "Retry", exact: true }).click();
  await expect.element(changes.getByText("No files changed in this comparison")).toBeVisible();
});

it("refreshes the task when Retry follows a pull request whose head changed", async () => {
  fake.tasks.set("40", taskWithChanges());
  fake.staleHead = prHead;
  await mount(40);
  await (await pullRequestsSection()).getByText("Changes", { exact: true }).nth(1).click();
  const changes = page.getByRole("region", { name: "Changes for pull request #42", exact: true });
  await expect
    .element(
      changes.getByText("The pull request changed while usine read its files.", { exact: false }),
    )
    .toBeVisible();
  const pushed = CommitSha.make("e".repeat(40));
  fake.tasks.set(
    "40",
    TaskView.make({
      ...taskWithChanges(),
      items: EffectArray.map(taskWithChanges().items, (item) =>
        TaskItemView.make({
          ...item,
          pullRequest:
            item.pullRequest === null
              ? null
              : TaskPullRequestState.make({ ...item.pullRequest, head: pushed }),
        }),
      ),
    }),
  );
  const requests = fake.taskRequests.length;
  await changes.getByRole("button", { name: "Retry", exact: true }).click();
  await expect.element(changes.getByText("src/reader.ts", { exact: true })).toBeVisible();
  expect(fake.taskRequests.length).toBeGreaterThan(requests);
  expect(fake.fileRequests.at(-1)).toContain("head=" + pushed);
});

const openIssueTab = async () => {
  await mount(40);
  await page.getByRole("tab", { name: "Issue #40", exact: true }).click();
  const thread = page.getByRole("region", { name: /^Comments/u });
  await expect.element(thread).toBeVisible();
  return thread;
};

// Catches an Issue tab that shows only the description, or that loses the order of the thread.
it("shows the issue's description, then its comments and review comments in order", async () => {
  fake.itemPages.set(40, {
    entries: [
      itemEntry(0, "The reader stops early.", { kind: "body" }),
      itemEntry(1, "Reproduced on **main**.", { at: "2026-10-18T09:00:00Z" }),
      itemEntry(2, "Fixed.", { author: null, at: "2026-10-18T10:00:00Z" }),
      itemEntry(3, "Rename it.", { kind: "review-comment", author: "ada", path: "src/reader.ts" }),
    ],
    entriesTotal: 4,
    omitted: 4,
    next: null,
  });
  const thread = await openIssueTab();
  const description = page.getByText("The reader stops early.", { exact: true });
  await expect.element(description).toBeVisible();
  expect(
    description.element().compareDocumentPosition(thread.element()) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).not.toBe(0);
  const [first, second, review] = thread.getByRole("listitem").elements();
  expect(first?.textContent).toMatch(/^PhilDLComment.+Reproduced on main\.$/u);
  expect(first?.querySelector("time")?.dateTime).toBe("2026-10-18T09:00:00Z");
  expect(second?.textContent).toMatch(/^Deleted accountComment.*Fixed\.$/u);
  expect(review?.textContent).toBe("adaReview commentsrc/reader.tsRename it.");
  await expect
    .element(thread.getByRole("link", { name: "4 more comments are on GitHub" }))
    .toBeVisible();
});

// A page ends inside the entry that doesn't fit, so the stored entries after it are missing too.
it("counts the stored comments after a comment that the page cuts", async () => {
  fake.itemPages.set(40, {
    entries: [
      itemEntry(0, "The reader stops early.", { kind: "body" }),
      itemEntry(1, "Cut short", { length: 90_000 }),
    ],
    entriesTotal: 4,
    omitted: 3,
    next: ItemEntryCursor.make({ entry: 1, offset: "Cut short".length }),
  });
  const thread = await openIssueTab();
  expect(
    thread
      .getByRole("listitem")
      .elements()
      .map((entry) => entry.textContent),
  ).toEqual(["PhilDLCommentCut shortThe rest is on GitHub"]);
  await expect
    .element(thread.getByRole("link", { name: "5 more comments are on GitHub" }))
    .toBeVisible();
});

// Catches a tab that hides the thread when a long description takes the whole page.
it("links to the stored comments that a cut description leaves out", async () => {
  const text = "word ".repeat(3_900);
  fake.itemPages.set(40, {
    entries: [itemEntry(0, text, { kind: "body", length: 22_000 })],
    entriesTotal: 3,
    omitted: 0,
    next: ItemEntryCursor.make({ entry: 0, offset: text.length }),
  });
  const thread = await openIssueTab();
  expect(thread.getByRole("listitem").elements()).toHaveLength(0);
  await expect
    .element(thread.getByRole("link", { name: "2 more comments are on GitHub" }))
    .toBeVisible();
  await expect
    .element(page.getByRole("link", { name: "The rest is on GitHub", exact: true }))
    .toBeVisible();
});
