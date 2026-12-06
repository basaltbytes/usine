import { PermissionGrant, ProjectScope } from "@usine/core/access";
import { ItemNumber } from "@usine/core/item";
import {
  AttemptRunning,
  BranchPattern,
  ChecksFailed,
  ChecksMissing,
  ChecksPending,
  DraftPullRequest,
  HeadMoved,
  MergeabilityUnknown,
  MergeConflict,
  MergeMethodNotAllowed,
  type MergeRefusal,
  PullRequestNotOpen,
  ReleasePullRequest,
} from "@usine/core/merge";
import { OperatorLogin } from "@usine/core/operator";
import { ProjectId } from "@usine/core/project";
import { CommitSha } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import {
  TaskItemView,
  TaskMergeView,
  TaskPullRequestState,
  TaskView,
} from "@usine/orchestrator/operator";
import { Array as EffectArray } from "effect";
import { flushSync } from "react-dom";
import { expect, it } from "vitest";
import { page } from "vitest/browser";
import { taskQuery } from "~/lib/tasks/queries";
import { overviewQuery } from "~/lib/overview";
import { fullTask, taskRepository } from "~/lib/tasks/fixture";
import {
  app,
  fake,
  history,
  mount,
  prHead,
  setupTaskPage,
  taskWithChanges,
} from "./task.page.fixture";

setupTaskPage();

/** `taskWithChanges`, with each pull request in `open` open and the rest as they are. */
const taskWithOpen = (...open: ReadonlyArray<number>) => {
  const task = taskWithChanges();
  return TaskView.make({
    ...task,
    items: EffectArray.map(task.items, (item) =>
      open.includes(item.number) ? TaskItemView.make({ ...item, state: "pr-open" }) : item,
    ),
  });
};
const mergeButton = (name = "Merge") => page.getByRole("button", { name, exact: true });
const taskHeader = () =>
  page.elementLocator(
    page.getByRole("heading", { level: 1 }).element().closest("header") ?? document.body,
  );

it("merges an open pull request at the head the page shows, after a confirmation that names it", async () => {
  fake.tasks.set("40", taskWithChanges());
  await mount(40);
  await expect.element(mergeButton()).toBeEnabled();
  expect(fake.mergeChecks).toEqual([
    `${globalThis.location.origin}/api/projects/${taskRepository}/pulls/42/merge?head=${prHead}`,
  ]);

  await mergeButton().click();
  const dialog = page.getByRole("alertdialog");
  await expect.element(dialog).toMatchTextContent("Merge pull request #42?");
  await expect
    .element(dialog)
    .toMatchTextContent("#42 Fix the flaky reader test at aaaaaaa, squashed into one commit.");

  // The task refetch answers only later, so the merged state shows before it.
  let release = () => {};
  fake.taskDelay = new Promise<void>((resolve) => {
    release = resolve;
  });
  const merged = taskWithChanges();
  fake.tasks.set(
    "40",
    TaskView.make({
      ...merged,
      items: EffectArray.map(merged.items, (item) =>
        item.number === 42 ? TaskItemView.make({ ...item, state: "pr-merged" }) : item,
      ),
      merges: [
        TaskMergeView.make({
          pullRequest: ItemNumber.make(42),
          method: "squash",
          head: prHead,
          commit: CommitSha.make("f".repeat(40)),
          mergedBy: OperatorLogin.make("octocat"),
          mergedAt: "2026-10-07T09:00:00.000Z",
        }),
      ],
    }),
  );
  try {
    await dialog.getByRole("button", { name: "Merge", exact: true }).click();
    await expect
      .poll(() => fake.merges)
      .toEqual([{ path: `/api/projects/${taskRepository}/pulls/42/merge`, head: prHead }]);
    await expect
      .element(taskHeader().getByRole("link", { name: "Pull request #42, merged", exact: true }))
      .toBeVisible();
    await expect.element(mergeButton()).not.toBeInTheDocument();
  } finally {
    release();
  }
  const line = history().getByRole("listitem").first();
  await expect
    .element(line)
    .toMatchTextContent(/^Merged\s*#42\s*with squash at\s*aaaaaaa\s*by octocat/u);
  await expect
    .element(line.getByRole("link", { name: "aaaaaaa" }))
    .toHaveAttribute("href", `https://github.com/${taskRepository}/commit/${prHead}`);
  expect(line.element().querySelector("time")?.dateTime).toBe("2026-10-07T09:00:00.000Z");
});

it("closes the confirmation when the head moves, and says so", async () => {
  fake.tasks.set("40", taskWithChanges());
  await mount(40);
  await mergeButton().click();
  const dialog = page.getByRole("alertdialog");
  await expect.element(dialog).toMatchTextContent("at aaaaaaa");

  const pushed = CommitSha.make("e".repeat(40));
  const task = taskWithChanges();
  app.queryClient.setQueryData(
    taskQuery(taskRepository, ItemNumber.make(40)).queryKey,
    TaskView.make({
      ...task,
      items: EffectArray.map(task.items, (item) =>
        item.pullRequest === null
          ? item
          : TaskItemView.make({
              ...item,
              pullRequest: TaskPullRequestState.make({ ...item.pullRequest, head: pushed }),
            }),
      ),
    }),
  );
  await expect.element(dialog).not.toBeInTheDocument();
  await expect
    .element(mergeButton())
    .toHaveAccessibleDescription("Head moved to eeeeeee while you confirmed");
  await expect.element(mergeButton()).toBeEnabled();
  expect(fake.merges).toEqual([]);

  await mergeButton().click();
  await expect.element(page.getByRole("alertdialog")).toMatchTextContent("at eeeeeee");
});

it("shows why a merge failed", async () => {
  fake.tasks.set("40", taskWithChanges());
  fake.mergeRejection = "usine can't merge basaltbytes/usine#42: A check on the head failed.";
  await mount(40);
  await mergeButton().click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Merge", exact: true }).click();
  await expect.element(page.getByText("Could not merge the pull request")).toBeVisible();
  await expect.element(page.getByText(fake.mergeRejection)).toBeVisible();
  await expect.element(mergeButton()).toBeVisible();
});

it.each<{ readonly refusal: MergeRefusal; readonly label: string }>([
  {
    refusal: HeadMoved.make({ expected: prHead, actual: CommitSha.make("e".repeat(40)) }),
    label: "Head moved to eeeeeee",
  },
  { refusal: PullRequestNotOpen.make({ state: "closed" }), label: "Pull request closed" },
  { refusal: DraftPullRequest.make({}), label: "Draft pull request" },
  {
    refusal: ReleasePullRequest.make({
      branch: "changeset-release/main",
      pattern: BranchPattern.make("changeset-release/*"),
    }),
    label: "Release pull request",
  },
  { refusal: MergeConflict.make({}), label: "Conflicts with the base" },
  { refusal: MergeabilityUnknown.make({}), label: "Conflict check not finished" },
  { refusal: ChecksMissing.make({}), label: "No checks reported" },
  { refusal: ChecksPending.make({}), label: "Checks pending" },
  { refusal: ChecksFailed.make({}), label: "Checks failed" },
  {
    refusal: AttemptRunning.make({ runId: RunId.make("run-again"), state: "Running" }),
    label: "Attempt running",
  },
  {
    refusal: AttemptRunning.make({ runId: RunId.make("run-again"), state: "Queued" }),
    label: "Attempt queued",
  },
  {
    refusal: MergeMethodNotAllowed.make({ method: "rebase" }),
    label: "Merge method rebase not allowed",
  },
])("turns Merge off and names why: $label", async ({ refusal, label }) => {
  fake.tasks.set("40", taskWithChanges());
  fake.mergeRefusal = refusal;
  await mount(40);
  await expect.element(mergeButton()).toHaveAccessibleDescription(label);
  await expect.element(mergeButton()).toBeDisabled();
  await expect
    .element(taskHeader().getByText(label, { exact: true }))
    .toHaveAttribute("aria-description", `Refused: ${refusal._tag}`);
});

it("turns Merge off while the check loads, when it fails, and without a recorded head", async () => {
  fake.tasks.set("40", taskWithChanges());
  fake.mergeRefusal = "failure";
  let release = () => {};
  fake.mergeCheckDelay = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    await mount(40);
    await expect.element(mergeButton()).toHaveAccessibleDescription("Checking the pull request…");
    await expect.element(mergeButton()).toBeDisabled();
  } finally {
    release();
  }
  await expect
    .element(mergeButton())
    .toHaveAccessibleDescription("Could not check the pull request");
  await expect.element(mergeButton()).toBeDisabled();

  flushSync(() => app.root.render(null));
  app.queryClient.clear();
  app.queryClient.setQueryData(overviewQuery().queryKey, fake.overview);
  fake.mergeChecks = [];
  fake.tasks.set("40", fullTask());
  await mount(40);
  await expect.element(mergeButton()).toHaveAccessibleDescription("Head not recorded yet");
  await expect.element(mergeButton()).toBeDisabled();
  expect(fake.mergeChecks).toEqual([]);
});

it("names each open pull request on its Merge button when the task has several", async () => {
  fake.tasks.set("40", taskWithOpen(41));
  await mount(40);
  await expect.element(mergeButton("Merge #41")).toBeEnabled();
  await expect.element(mergeButton("Merge #42")).toBeEnabled();
  await expect.element(mergeButton()).not.toBeInTheDocument();
});

it("offers no Merge to a member who can't maintain the project", async () => {
  fake.tasks.set("40", taskWithChanges());
  const project = ProjectScope.make({ project: ProjectId.make("basaltbytes-usine") });
  await mount(40, 1280, taskRepository, [
    PermissionGrant.make({ permission: "read", scope: project }),
    PermissionGrant.make({ permission: "operate", scope: project }),
  ]);
  await expect
    .element(page.getByRole("button", { name: "Move pull request #42 to another lane" }))
    .toBeVisible();
  await expect.element(page.getByRole("button", { name: /^Merge/u })).not.toBeInTheDocument();
  expect(fake.mergeChecks).toEqual([]);
});
