// @module-tag timing
import { notifyManager } from "@tanstack/react-query";
import { PullRequestNumber } from "@usine/core/item";
import { allowed, refused } from "@usine/core/can";
import { Message, MessageCode } from "@usine/core/message";
import { OperatorLogin } from "@usine/core/operator";
import { CommitSha } from "@usine/core/repository";
import { TaskItemView, TaskMergeView, TaskPullRequestState, TaskView } from "@usine/api/task";
import { Array as EffectArray } from "effect";
import { flushSync } from "react-dom";
import { expect, it } from "vitest";
import { page } from "vitest/browser";
import { mergeCheckKey } from "~/features/tasks/queries";
import { taskQuery } from "~/lib/tasks/queries";
import { overviewQuery } from "~/lib/overview";
import { navigationView, taskPageView } from "~/lib/testing/views";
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

/** Returns a merge check's refused entry with `code` and `message`. */
const refusedWith = (code: string, message: string) =>
  refused(Message.make({ code: MessageCode.make(code), data: {}, message }));

/** Reads the merge checks again, as a refresh of the task does, and waits until the page has them. */
const checkAgain = async () => {
  await app.queryClient.invalidateQueries({ queryKey: mergeCheckKey });
  // The query's observers are notified on this schedule, before this callback.
  await new Promise<void>((resolve) => notifyManager.schedule(resolve));
};

const pushed = CommitSha.make("e".repeat(40));

/**
 * Shows the task with its pull requests at `head`, as a refresh does after a push. A null `head`
 * leaves them without a recorded one.
 */
const moveHead = (head: CommitSha | null) => {
  const task = taskWithChanges();
  app.queryClient.setQueryData(
    taskQuery(taskRepository, PullRequestNumber.make(40)).queryKey,
    taskPageView(
      TaskView.make({
        ...task,
        items: EffectArray.map(task.items, (item) =>
          item.pullRequest === null
            ? item
            : TaskItemView.make({
                ...item,
                pullRequest:
                  head === null ? null : TaskPullRequestState.make({ ...item.pullRequest, head }),
              }),
        ),
      }),
    ),
  );
};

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
          pullRequest: PullRequestNumber.make(42),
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
      .toEqual([
        {
          path: `/api/projects/${taskRepository}/pulls/42/merge`,
          head: prHead,
          method: "squash",
        },
      ]);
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

  moveHead(pushed);
  await expect.element(dialog).not.toBeInTheDocument();
  await expect
    .element(mergeButton())
    .toHaveAccessibleDescription("Head moved to eeeeeee while you confirmed");
  await expect.element(mergeButton()).toBeEnabled();
  expect(fake.merges).toEqual([]);

  await mergeButton().click();
  await expect.element(dialog).toMatchTextContent("at eeeeeee");

  // The check of the first head is still cached, so it answers at once.
  moveHead(prHead);
  await expect.element(dialog).not.toBeInTheDocument();
  await expect
    .element(mergeButton())
    .toHaveAccessibleDescription("Head moved to aaaaaaa while you confirmed");

  // No dialog was open when the head moved again.
  moveHead(pushed);
  await expect.element(mergeButton()).not.toHaveAccessibleDescription();
  await mergeButton().click();
  await expect.element(dialog).toMatchTextContent("at eeeeeee");
  moveHead(prHead);
  await expect
    .element(mergeButton())
    .toHaveAccessibleDescription("Head moved to aaaaaaa while you confirmed");

  // A refusal supersedes the notice, which doesn't come back with the next allowed check.
  fake.mergeCan = refusedWith("merge.checks_failed", "A check on the head failed.");
  await checkAgain();
  await expect.element(mergeButton()).toHaveAccessibleDescription("A check on the head failed.");
  fake.mergeCan = allowed;
  await checkAgain();
  await expect.element(mergeButton()).toBeEnabled();
  await expect.element(mergeButton()).not.toHaveAccessibleDescription();
});

// Catches a dialog that still offers the merge at a head that the task no longer records.
it("closes the confirmation when the task loses the recorded head", async () => {
  fake.tasks.set("40", taskWithChanges());
  await mount(40);
  await mergeButton().click();
  const dialog = page.getByRole("alertdialog");
  await expect.element(dialog).toBeVisible();

  moveHead(null);
  await expect.element(mergeButton()).toHaveAccessibleDescription("Head not recorded yet");
  await expect.element(dialog).not.toBeInTheDocument();
  expect(fake.merges).toEqual([]);
});

it("keeps the title that the confirmation opened with when the pull request is renamed", async () => {
  fake.tasks.set("40", taskWithChanges());
  await mount(40);
  await mergeButton().click();
  const dialog = page.getByRole("alertdialog");
  const opened = "#42 Fix the flaky reader test at aaaaaaa, squashed into one commit.";
  await expect.element(dialog).toMatchTextContent(opened);

  const task = taskWithChanges();
  fake.tasks.set(
    "40",
    TaskView.make({
      ...task,
      items: EffectArray.map(task.items, (item) =>
        item.number === 42 ? TaskItemView.make({ ...item, title: "Renamed live PR" }) : item,
      ),
    }),
  );
  await app.queryClient.invalidateQueries({
    queryKey: taskQuery(taskRepository, PullRequestNumber.make(40)).queryKey,
  });
  await expect.poll(() => document.body.textContent).toContain("Renamed live PR");
  await expect.element(dialog).toMatchTextContent(opened);

  // The next confirmation names the new title.
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  await mergeButton().click();
  await expect.element(dialog).toMatchTextContent("#42 Renamed live PR at aaaaaaa");
});

/** Expects an enabled Merge without a notice, whose confirmation says `phrase`. */
const expectOffered = async (phrase: string) => {
  await expect.element(mergeButton()).toBeEnabled();
  await expect.element(mergeButton()).not.toHaveAccessibleDescription();
  await mergeButton().click();
  await expect.element(page.getByRole("alertdialog")).toMatchTextContent(phrase);
};

it("closes the confirmation when the merge method changes, and then merges with the new one", async () => {
  fake.tasks.set("40", taskWithChanges());
  await mount(40);
  await mergeButton().click();
  const dialog = page.getByRole("alertdialog");
  await expect.element(dialog).toMatchTextContent("squashed into one commit");

  fake.mergeMethod = "rebase";
  await checkAgain();
  await expect.element(dialog).not.toBeInTheDocument();
  await expect
    .element(mergeButton())
    .toHaveAccessibleDescription("Merge method changed to rebase while you confirmed");

  // The first method coming back doesn't reopen a confirmation that closed.
  fake.mergeMethod = "squash";
  await checkAgain();
  await expect.element(mergeButton()).not.toHaveAccessibleDescription();
  await expect.element(dialog).not.toBeInTheDocument();

  fake.mergeMethod = "rebase";
  await checkAgain();
  await mergeButton().click();
  await expect.element(dialog).toMatchTextContent("rebased onto the base branch");
  expect(fake.merges).toEqual([]);
  await dialog.getByRole("button", { name: "Merge", exact: true }).click();
  await expect
    .poll(() => fake.merges)
    .toEqual([
      { path: `/api/projects/${taskRepository}/pulls/42/merge`, head: prHead, method: "rebase" },
    ]);
});

it("keeps the confirmation closed when a check refuses the merge and a later one allows it", async () => {
  fake.tasks.set("40", taskWithChanges());
  await mount(40);
  await mergeButton().click();
  const dialog = page.getByRole("alertdialog");
  await expect.element(dialog).toBeVisible();

  fake.mergeCan = refusedWith("merge.checks_failed", "A check on the head failed.");
  await checkAgain();
  await expect.element(dialog).not.toBeInTheDocument();

  fake.mergeCan = allowed;
  await checkAgain();
  await expect.element(mergeButton()).toBeEnabled();
  await expect.element(dialog).not.toBeInTheDocument();
});

it.each([
  {
    answer: "a refusal",
    mergeCan: refusedWith("merge.checks_failed", "A check on the head failed."),
    note: "A check on the head failed.",
  },
  {
    answer: "a failed check",
    mergeCan: "failure" as const,
    note: "Could not check the pull request",
  },
])(
  "reports no change while confirming once $answer closed the confirmation",
  async ({ mergeCan, note }) => {
    fake.tasks.set("40", taskWithChanges());
    await mount(40);
    await mergeButton().click();
    const dialog = page.getByRole("alertdialog");
    await expect.element(dialog).toBeVisible();

    fake.mergeCan = mergeCan;
    await checkAgain();
    await expect.element(dialog).not.toBeInTheDocument();
    await expect.element(mergeButton()).toHaveAccessibleDescription(note);

    fake.mergeCan = allowed;
    await checkAgain();
    await expect.element(mergeButton()).toBeEnabled();

    fake.mergeMethod = "rebase";
    await checkAgain();
    await expectOffered("rebased onto the base branch");
  },
);

it("drops the notice of a changed method once a later check answers something else", async () => {
  fake.tasks.set("40", taskWithChanges());
  await mount(40);
  await mergeButton().click();
  await expect.element(page.getByRole("alertdialog")).toBeVisible();
  const changed = "Merge method changed to rebase while you confirmed";
  fake.mergeMethod = "rebase";
  await checkAgain();
  await expect.element(mergeButton()).toHaveAccessibleDescription(changed);
  // The same answer again keeps the notice.
  await checkAgain();
  await expect.element(mergeButton()).toHaveAccessibleDescription(changed);

  fake.mergeMethod = "merge";
  await checkAgain();
  await expect.element(mergeButton()).not.toHaveAccessibleDescription();
  // No dialog was open when the method changed back.
  fake.mergeMethod = "rebase";
  await checkAgain();
  await expectOffered("rebased onto the base branch");
});

it("shows the server's sentence when it refuses the confirmed method", async () => {
  fake.tasks.set("40", taskWithChanges());
  await mount(40);
  await mergeButton().click();
  const message =
    "The merge method changed from squash to rebase. Check the merge again before you confirm it.";
  fake.mergeRejection = {
    code: "merge.method_changed",
    data: { expected: "squash", actual: "rebase" },
    message,
  };
  fake.mergeMethod = "rebase";
  const dialog = page.getByRole("alertdialog");
  await dialog.getByRole("button", { name: "Merge", exact: true }).click();
  await expect.element(page.getByText(message)).toBeVisible();
  expect(fake.merges).toHaveLength(1);

  // The refusal reads the check again, so the next confirmation names the new method.
  await expect.poll(() => fake.mergeChecks).toHaveLength(2);
  await expect.element(mergeButton()).toBeEnabled();
  await mergeButton().click();
  await expect.element(dialog).toMatchTextContent("rebased onto the base branch");
});

it("shows why a merge failed", async () => {
  fake.tasks.set("40", taskWithChanges());
  fake.mergeRejection = {
    code: "merge.checks_failed",
    data: {},
    message: "A check on the head failed.",
  };
  await mount(40);
  await mergeButton().click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Merge", exact: true }).click();
  await expect.element(page.getByText("Could not merge the pull request")).toBeVisible();
  await expect.element(page.getByText("A check on the head failed.")).toBeVisible();
  await expect.element(mergeButton()).toBeVisible();
});

it.each([
  { code: "merge.head_moved", message: "The head moved from eeeeeee to fffffff." },
  { code: "merge.checks_failed", message: "A check on the head failed." },
  { code: "merge.no_method", message: "The repository allows no merge method that usine can use." },
  { code: "access.denied", message: "You need the maintain permission on basaltbytes-usine." },
])("turns Merge off and shows the server's sentence for $code", async ({ code, message }) => {
  fake.tasks.set("40", taskWithChanges());
  fake.mergeCan = refusedWith(code, message);
  await mount(40);
  await expect.element(mergeButton()).toHaveAccessibleDescription(message);
  await expect.element(mergeButton()).toBeDisabled();
});

it("turns Merge off while the check loads, when it fails, and without a recorded head", async () => {
  fake.tasks.set("40", taskWithChanges());
  fake.mergeCan = "failure";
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
  app.queryClient.setQueryData(overviewQuery().queryKey, navigationView(fake.overview));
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

it("offers Merge on the task page of an open pull request, which no board card offers", async () => {
  fake.tasks.set("40", taskWithChanges());
  await mount(40);
  await expect.element(mergeButton()).toBeEnabled();
  expect(fake.mergeChecks).toHaveLength(1);
});

// Catches the error of the former head on a button that waits for the check of the new one.
it("drops the error of a failed check once the head moves", async () => {
  fake.tasks.set("40", taskWithChanges());
  fake.mergeCan = "failure";
  await mount(40);
  await expect
    .element(mergeButton())
    .toHaveAccessibleDescription("Could not check the pull request");
  let release = () => {};
  fake.mergeCheckDelay = new Promise<void>((resolve) => {
    release = resolve;
  });
  fake.mergeCan = allowed;
  moveHead(pushed);
  await expect.element(mergeButton()).toHaveAccessibleDescription("Checking the pull request…");
  release();
  await expect.element(mergeButton()).toBeEnabled();
});

// Catches a second merge that starts while the server still makes the first.
it("turns the other Merge buttons off until a merge ends", async () => {
  fake.tasks.set("40", taskWithOpen(41));
  let release = () => {};
  fake.mergeDelay = new Promise<void>((resolve) => {
    release = resolve;
  });
  fake.mergeRejection = {
    code: "merge.checks_failed",
    data: {},
    message: "A check on the head failed.",
  };
  await mount(40);
  await expect.element(mergeButton("Merge #41")).toBeEnabled();
  await mergeButton("Merge #42").click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Merge", exact: true }).click();
  await expect.poll(() => fake.merges).toHaveLength(1);
  await expect.element(mergeButton("Merge #41")).toBeDisabled();
  release();
  await expect.element(mergeButton("Merge #41")).toBeEnabled();
});
