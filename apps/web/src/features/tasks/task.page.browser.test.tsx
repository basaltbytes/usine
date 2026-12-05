import { LaneName } from "@usine/config/board";
import { AttemptId, AttemptNumber, AttemptTask } from "@usine/core/attempt";
import { LoopName } from "@usine/core/loop";
import { RunId } from "@usine/core/run";
import { CommitSha } from "@usine/core/repository";
import { ChangedFile, FileChanges } from "@usine/github/file-changes";
import {
  TaskAttemptChangesView,
  TaskItemView,
  TaskPullRequestState,
} from "@usine/orchestrator/operator";
import { administratorPermissions } from "@usine/core/access";
import { PermissionsContext, sessionQuery } from "~/lib/permissions";
import { ItemNumber } from "@usine/core/item";
import { RepositoryName } from "@usine/core/repository";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import {
  AttemptView,
  FactoryOverview,
  ItemEntryView,
  ItemView,
  ProjectView,
  ReadyOverview,
  RunDetailView,
  RunTextPageView,
  RunView,
  TaskRunLaneView,
  TaskView,
} from "@usine/orchestrator/operator";
import { Array as EffectArray, Option, Schema } from "effect";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { page, userEvent } from "vitest/browser";
import { taskQuery } from "~/lib/tasks/queries";
import { routeTree } from "~/route-tree.gen";
import { overviewQuery } from "~/lib/overview";
import { fullTask, quietTask, taskOverview, taskRepository } from "~/lib/tasks/fixture";
import "~/index.css";

interface Sent {
  readonly method: string;
  readonly path: string;
}

let host: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;
let router: ReturnType<typeof createRouter<typeof routeTree>>;
let sent: Array<Sent>;
let tasks: Map<string, TaskView>;
let taskUnavailable: boolean;
let taskDelay: Promise<void> | undefined;
let taskRequests: Array<string>;
let overview: FactoryOverview;
let fileRequests: Array<string>;
let fileFailure: boolean;
let emptyFiles: boolean;
let staleHead: CommitSha | undefined;
let changedPath: string;
/** The result message of each Run that has one, by Run ID. */
let results: Map<string, string>;
const prHead = CommitSha.make("a".repeat(40));
const attemptHead = CommitSha.make("c".repeat(40));
const attemptId = AttemptId.make("attempt-changes");
const changesOf = (head: CommitSha) =>
  FileChanges.make({
    base: CommitSha.make("b".repeat(40)),
    head,
    filesTruncated: head === attemptHead,
    files: emptyFiles
      ? []
      : [
          ChangedFile.make({
            path: changedPath,
            oldPath: "src/old-reader.ts",
            status: "renamed",
            additions: 1,
            deletions: 1,
            patch: {
              kind: "text",
              text:
                head === attemptHead
                  ? "@@ -1 +1 @@\n-before\n+attempt change"
                  : "@@ -1 +1 @@\n-before\n+whole PR change",
              truncated: head === attemptHead,
            },
            test: false,
            generated: false,
          }),
          ChangedFile.make({
            path: "test/reader.test.ts",
            oldPath: null,
            status: "added",
            additions: 1,
            deletions: 0,
            patch: { kind: "text", text: "@@ -0,0 +1 @@\n+test", truncated: false },
            test: true,
            generated: false,
          }),
          ChangedFile.make({
            path: "pnpm-lock.yaml",
            oldPath: null,
            status: "modified",
            additions: 0,
            deletions: 0,
            patch: { kind: "omitted" },
            test: false,
            generated: true,
          }),
        ],
  });
const taskWithChanges = () => {
  const task = fullTask();
  return TaskView.make({
    ...task,
    items: EffectArray.map(task.items, (item) =>
      TaskItemView.make({
        ...item,
        pullRequest:
          item.kind === "pr"
            ? TaskPullRequestState.make({
                base: CommitSha.make("b".repeat(40)),
                head: prHead,
                checks: "SUCCESS",
                review: "APPROVED",
              })
            : null,
      }),
    ),
    attemptChanges: [
      TaskAttemptChangesView.make({
        runId: RunId.make("run-dev"),
        attemptId,
        number: AttemptNumber.make(1),
        loop: LoopName.make("start-dev"),
        pullRequest: ItemNumber.make(42),
        base: CommitSha.make("d".repeat(40)),
        head: attemptHead,
      }),
    ],
  });
};

const json = (body: string, status = 200) =>
  new Response(body, { status, headers: { "content-type": "application/json" } });

// The operator client uses `globalThis.fetch`, so this fake server answers the page's requests.
globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(
    input instanceof Request ? input.url : String(input),
    globalThis.location.href,
  );
  const method = init?.method ?? (input instanceof Request ? input.method : "GET");
  if (url.pathname.endsWith("/files")) {
    fileRequests.push(url.toString());
    if (fileFailure)
      return json(
        JSON.stringify({ error: "GitHubApiError", message: "GitHub is unavailable" }),
        502,
      );
    const head = CommitSha.make(url.searchParams.get("head") ?? prHead);
    if (head === staleHead)
      return json(
        JSON.stringify({
          error: "PullRequestFilesChangedError",
          message:
            "The pull request base or head changed. Refresh the task to load the latest changes.",
        }),
        409,
      );
    return json(JSON.stringify(Schema.encodeSync(FileChanges)(changesOf(head))));
  }
  if (url.pathname === "/api/overview")
    return json(JSON.stringify(Schema.encodeSync(FactoryOverview)(overview)));
  if (/^\/api\/projects\/[^/]+$/u.test(url.pathname)) {
    const project = overview.projects[0];
    if (project !== undefined) return json(JSON.stringify(Schema.encodeSync(ProjectView)(project)));
    return json("{}", 404);
  }
  if (url.pathname === "/api/agents") return json('["developer","reviewer"]');
  const described = /\/items\/(\d+)$/u.exec(url.pathname)?.[1];
  const item = [...tasks.values()]
    .flatMap(({ items }) => items)
    .find(({ number }) => String(number) === described);
  if (method === "GET" && item !== undefined) {
    const text = `Description of #${item.number}`;
    return json(
      JSON.stringify(
        Schema.encodeSync(ItemView)(
          ItemView.make({
            itemKey: item.itemKey,
            repository: taskRepository,
            kind: item.kind,
            number: item.number,
            title: item.title,
            url: item.url,
            state: item.state,
            labels: item.labels,
            author: null,
            entries: [
              ItemEntryView.make({
                entry: 0,
                kind: "body",
                author: null,
                at: null,
                text,
                offset: 0,
                length: text.length,
              }),
            ],
            entriesTotal: 1,
            omitted: 0,
            next: null,
          }),
        ),
      ),
    );
  }
  const resultOf = /^\/api\/runs\/([^/]+)\/text\/result$/u.exec(url.pathname)?.[1];
  if (method === "GET" && resultOf !== undefined) {
    const text = results.get(resultOf) ?? "";
    return json(
      JSON.stringify(
        Schema.encodeSync(RunTextPageView)(
          RunTextPageView.make({
            runId: RunId.make(resultOf),
            part: "result",
            attemptId: null,
            text,
            offset: 0,
            length: text.length,
            nextOffset: null,
          }),
        ),
      ),
    );
  }
  const detailOf = /^\/api\/runs\/([^/]+)$/u.exec(url.pathname)?.[1];
  const summary = [...tasks.values()].flatMap(({ runs }) => runs).find(({ id }) => id === detailOf);
  if (method === "GET" && summary !== undefined)
    return json(
      JSON.stringify(
        Schema.encodeSync(RunDetailView)(
          RunDetailView.make({
            run: RunView.make({
              ...summary,
              task: `Saved task of ${summary.loop}`,
              resultMessage: null,
              attempts: summary.attempts.map((attempt) =>
                AttemptView.make({ ...attempt, task: AttemptTask.make("Do the work.") }),
              ),
            }),
            agentDefinitionChanged: false,
            eventDedupKey: summary.id,
            eventPayload: {},
            transcript: [],
            sessionState: [],
            earlierTranscript: [],
          }),
        ),
      ),
    );
  const runHistory = /\/tasks\/(\d+)\/runs$/u.exec(url.pathname)?.[1];
  if (runHistory !== undefined) {
    const task = tasks.get(runHistory);
    return json(
      JSON.stringify({
        runs: task === undefined ? [] : Schema.encodeSync(TaskView)(task).runs,
        total: task?.runs.length ?? 0,
        nextOffset: null,
      }),
    );
  }
  const number = /\/tasks\/(\d+)$/u.exec(url.pathname)?.[1];
  if (number !== undefined) {
    taskRequests.push(number);
    await taskDelay;
    if (taskUnavailable)
      return json(
        JSON.stringify({ error: "BackendUnavailableError", message: "GitHub is unavailable" }),
        503,
      );
    const task = tasks.get(number);
    return task === undefined
      ? json(
          JSON.stringify({
            error: "BoardItemNotFoundError",
            message: `Item ${taskRepository}#${number} was not found on the Board.`,
          }),
          404,
        )
      : json(JSON.stringify(Schema.encodeSync(TaskView)(task)));
  }
  sent.push({ method, path: url.pathname });
  return json('{"ok":true}');
};

const mount = async (number: number | string, width = 1280, repository = taskRepository) => {
  await page.viewport(width, 900);
  queryClient.setQueryData(sessionQuery().queryKey, { permissions: administratorPermissions });
  router = createRouter({
    routeTree,
    history: createMemoryHistory({
      initialEntries: [`/projects/${repository}/tasks/${number}`],
    }),
    context: { queryClient },
    defaultPendingMs: 0,
    defaultPendingMinMs: 0,
  });
  const loaded = router.load();
  flushSync(() =>
    root.render(
      <PermissionsContext.Provider value={administratorPermissions}>
        <QueryClientProvider client={queryClient}>
          <RouterProvider router={router} />
        </QueryClientProvider>
      </PermissionsContext.Provider>,
    ),
  );
  await loaded;
};

const history = () => page.getByRole("region", { name: /^History/u });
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

beforeEach(() => {
  document.documentElement.classList.add("dark");
  sent = [];
  fileRequests = [];
  fileFailure = false;
  emptyFiles = false;
  staleHead = undefined;
  changedPath = "src/reader.ts";
  results = new Map();
  taskUnavailable = false;
  taskDelay = undefined;
  taskRequests = [];
  overview = taskOverview();
  tasks = new Map([
    ["40", fullTask()],
    ["12", quietTask()],
  ]);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClient.setQueryData(overviewQuery().queryKey, overview);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  document.documentElement.classList.remove("dark");
  flushSync(() => root.unmount());
  queryClient.clear();
  host.remove();
});

it("names the originating issue in the breadcrumb for a secondary repository in other casing", async () => {
  overview = ReadyOverview.make({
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
  queryClient.setQueryData(overviewQuery().queryKey, overview);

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
    .poll(() => sent)
    .toContainEqual({
      method: "POST",
      path: `/api/projects/${taskRepository}/items/42/lane`,
    });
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
  await expect.poll(() => router.state.location.search).toMatchObject({ run: "run-dev" });
  expect(router.state.location.pathname).toBe("/projects/basaltbytes-usine/tasks/40");
});

it("offers only the actions that apply to each Run, and never a disabled button", async () => {
  await mount(40);
  await expect.element(stepOf("fix-ci").getByRole("button", { name: "Approve" })).toBeVisible();
  await stepOf("fix-ci")
    .getByRole("button", { name: /^Actions for/u })
    .click();
  expect(await menuItems()).toEqual(["Cancel run"]);
  await userEvent.keyboard("{Escape}");

  await expect.element(stepOf("start-dev").getByRole("button", { name: "Retry" })).toBeVisible();
  await stepOf("start-dev")
    .getByRole("button", { name: /^Actions for/u })
    .click();
  expect(await menuItems()).toEqual(["Edit and retry", "Mark resolved"]);
  await userEvent.keyboard("{Escape}");

  await stepOf("plan")
    .getByRole("button", { name: /^Actions for/u })
    .click();
  expect(await menuItems()).toEqual(["Run again", "Edit and run again"]);
  expect(document.querySelectorAll("button:disabled")).toHaveLength(0);
  await page.getByRole("menuitem", { name: "Edit and run again" }).click();
  const form = page.getByRole("form", { name: "Edit and run again" });
  await expect.element(form).toBeVisible();
  // The task has run summaries only, so the form reads the saved task from the run's detail.
  await expect.element(form.getByRole("textbox")).toHaveValue("Saved task of plan");

  await stepOf("fix-ci").getByRole("button", { name: "Approve" }).click();
  await expect
    .poll(() => sent)
    .toContainEqual({ method: "POST", path: "/api/runs/run-approve/approve" });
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
  await expect
    .element(
      pullRequests
        .getByRole("row")
        .nth(0)
        .getByRole("img", { name: "Pull request #41, merged", exact: true }),
    )
    .toBeInTheDocument();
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
  results.set(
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
  tasks.set(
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
  expect(runsOf(stageOf("In progress · 2nd pass"))).toEqual(["fix-ci", "fix-ci", "fix-ci"]);
  expect(runsOf(stageOf("Review"))).toEqual(["review-pr"]);
  expect(runsOf(stageOf("In progress"))).toEqual(["start-dev"]);
  // A Run triggered from no lane is grouped under its loop.
  expect(runsOf(stageOf("plan"))).toEqual(["plan"]);
});

it("moves to the originating Item's address, and explains an Item off the Board", async () => {
  tasks.set("42", fullTask());
  await mount(42);
  await expect
    .poll(() => router.state.location.pathname)
    .toBe("/projects/basaltbytes-usine/tasks/40");
  await expect.element(page.getByRole("heading", { level: 1 })).toBeVisible();

  flushSync(() => root.render(null));
  await mount(9999);
  await expect.element(page.getByText("Task not found")).toBeVisible();
});

it("shows pending navigation, then renders the loader's task without a second request", async () => {
  let release = () => {};
  taskDelay = new Promise<void>((resolve) => {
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
    expect(taskRequests).toEqual(["40"]);
  } finally {
    release();
    await mounted;
  }
});

it("retries a failed direct link and retains the task during a failed refresh", async () => {
  taskUnavailable = true;
  await mount(40);
  await expect.element(page.getByText("GitHub is unavailable", { exact: true })).toBeVisible();
  taskUnavailable = false;
  await page.getByRole("button", { name: "Try again", exact: true }).click();
  await expect
    .element(page.getByRole("heading", { level: 1 }))
    .toMatchTextContent("Rework the conversation reader");
  taskUnavailable = true;
  await queryClient.invalidateQueries({
    queryKey: taskQuery(taskRepository, ItemNumber.make(40)).queryKey,
  });
  await expect.element(page.getByText("Could not refresh the task")).toBeVisible();
  await expect
    .element(page.getByRole("heading", { level: 1 }))
    .toMatchTextContent("Rework the conversation reader");
  taskUnavailable = false;
  await queryClient.invalidateQueries({
    queryKey: taskQuery(taskRepository, ItemNumber.make(40)).queryKey,
  });
  await expect.element(page.getByText("Could not refresh the task")).not.toBeInTheDocument();
});

it("rejects an invalid task number before requesting it", async () => {
  await mount("not-a-number");
  await expect.element(page.getByText("Task not found", { exact: true })).toBeVisible();
  expect(taskRequests).toEqual([]);
});

it("shows whole-PR and attempt changes in place and reuses the immutable query", async () => {
  tasks.set("40", taskWithChanges());
  await mount(40);
  expect(fileRequests).toHaveLength(0);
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
  expect(fileRequests).toHaveLength(1);
  await changes.getByRole("combobox", { name: "Compare" }).selectOptions(attemptId);
  await expect.element(changes.getByText("Checks: passed")).not.toBeInTheDocument();
  await expect.element(changes.getByText("Review: approved")).not.toBeInTheDocument();
  await expect
    .element(changes.getByText("GitHub limited this file list.", { exact: false }))
    .toBeVisible();
  await changes.getByRole("button", { name: /src\/reader.ts/u }).click();
  await expect.element(changes.getByText("attempt change", { exact: false })).toBeVisible();
  expect(fileRequests).toHaveLength(2);
  expect(fileRequests[1]).toContain("scope=CommitRangeFiles");
  await changes.getByRole("combobox", { name: "Compare" }).selectOptions("whole");
  await expect.element(changes.getByText("Checks: passed")).toBeVisible();
  await expect.element(changes.getByText("Review: approved")).toBeVisible();
  await expect.element(changes.getByText("src/reader.ts", { exact: true })).toBeVisible();
  expect(fileRequests).toHaveLength(2);
  await pullRequests.getByText("Changes", { exact: true }).nth(1).click();
  await pullRequests.getByText("Changes", { exact: true }).nth(1).click();
  await expect.element(changes.getByText("src/reader.ts", { exact: true })).toBeVisible();
  expect(fileRequests).toHaveLength(2);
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
  tasks.set("40", retargeted);
  queryClient.setQueryData(taskQuery(taskRepository, ItemNumber.make(40)).queryKey, retargeted);
  await expect.poll(() => fileRequests.length).toBe(3);
  expect(fileRequests[2]).toContain("base=" + "f".repeat(40));
  expect(fileRequests[2]).toContain("head=" + prHead);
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
  tasks.set("40", changed);
  queryClient.setQueryData(taskQuery(taskRepository, ItemNumber.make(40)).queryKey, changed);
  await expect.poll(() => fileRequests.length).toBe(4);
  expect(fileRequests[3]).toContain("head=" + "e".repeat(40));
});

it("shows file marks and patch availability on a phone without widening the task page", async () => {
  changedPath = "src/transcript/reader/really-long-directory/reader-with-a-long-filename.ts";
  tasks.set("40", TaskView.make({ ...taskWithChanges(), attemptChanges: [] }));
  await mount(40, 390);
  await (await pullRequestsSection()).getByText("Changes", { exact: true }).nth(1).click();
  const changes = page.getByRole("region", { name: "Changes for pull request #42", exact: true });
  const path = changes.getByText(changedPath, { exact: true });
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
  tasks.set("40", taskWithChanges());
  fileFailure = true;
  await mount(40);
  await (await pullRequestsSection()).getByText("Changes", { exact: true }).nth(1).click();
  const changes = page.getByRole("region", { name: "Changes for pull request #42", exact: true });
  await expect.element(changes.getByText("Could not load changes", { exact: true })).toBeVisible();
  fileFailure = false;
  emptyFiles = true;
  await changes.getByRole("button", { name: "Retry", exact: true }).click();
  await expect.element(changes.getByText("No files changed in this comparison")).toBeVisible();
});

it("refreshes the task when Retry follows a pull request whose head changed", async () => {
  tasks.set("40", taskWithChanges());
  staleHead = prHead;
  await mount(40);
  await (await pullRequestsSection()).getByText("Changes", { exact: true }).nth(1).click();
  const changes = page.getByRole("region", { name: "Changes for pull request #42", exact: true });
  await expect
    .element(changes.getByText("The pull request base or head changed.", { exact: false }))
    .toBeVisible();
  const pushed = CommitSha.make("e".repeat(40));
  tasks.set(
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
  const requests = taskRequests.length;
  await changes.getByRole("button", { name: "Retry", exact: true }).click();
  await expect.element(changes.getByText("src/reader.ts", { exact: true })).toBeVisible();
  expect(taskRequests.length).toBeGreaterThan(requests);
  expect(fileRequests.at(-1)).toContain("head=" + pushed);
});
