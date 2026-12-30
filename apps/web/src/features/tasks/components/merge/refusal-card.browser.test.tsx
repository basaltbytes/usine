// @module-tag timing
import { allowed, refused } from "@usine/core/can";
import { Message, MessageCode } from "@usine/core/message";
import { expect, it } from "vitest";
import { page, userEvent } from "vitest/browser";
import { mergeCheckKey } from "~/features/tasks/queries";
import {
  app,
  fake,
  mount,
  setupTaskPage,
  taskWithChanges,
} from "~/features/tasks/task.page.fixture";

setupTaskPage();

const refusal = (code: string, message: string, data: { readonly [key: string]: string } = {}) =>
  refused(Message.make({ code: MessageCode.make(code), data, message }));
/** The refusal of a merge while `run` works on the task. */
const running = (run: string) =>
  refusal(
    "merge.attempt_running",
    `An attempt is running on the task, in run ${run.replaceAll("_", String.raw`\_`)}.`,
    { runId: run, state: "Running" },
  );
const checksFailed = refusal("merge.checks_failed", "A check on the head failed.");

const mergeButton = page.getByRole("button", { name: "Merge", exact: true });
const card = page.getByRole("dialog", { name: "Merge pull request #42" });
const checkAgain = card.getByRole("button", { name: "Check again" });

/** Opens the task page whose merge check answers `can`, with the pointer away from the button. */
const open = async (can: typeof fake.mergeCan) => {
  fake.tasks.set("40", taskWithChanges());
  fake.mergeCan = can;
  await mount(40);
  await userEvent.hover(page.getByRole("heading", { level: 1 }));
  await expect.element(mergeButton).toHaveAttribute("aria-disabled", "true");
};

/** Moves the keyboard focus to the Merge button with Tab. */
const tabToMerge = async () => {
  for (let tabs = 0; tabs < 60; tabs += 1) {
    if (document.activeElement === mergeButton.element()) return;
    await userEvent.tab();
  }
  throw new Error("Tab never reached the Merge button");
};

/** Holds the merge checks until the returned function is called. */
const holdChecks = () => {
  let release = () => {};
  fake.mergeCheckDelay = new Promise<void>((resolve) => {
    release = resolve;
  });
  return release;
};

/** The spinner of **Check again**. */
const spinner = () => checkAgain.element().querySelector("[data-slot=spinner]");

const searchPalette = async (words: string) => {
  await userEvent.keyboard("{Control>}k{/Control}");
  await page.getByRole("dialog", { name: "Commands" }).getByRole("combobox").fill(words);
};
const mergeOption = page.getByRole("option", { name: "Merge pull request #42", exact: true });

// Catches a reason in the header, where it was cut, a second control there that checks again, and a
// button that hover and focus don't reach.
it("shows only the greyed button in the header, and says why to screen readers", async () => {
  await open(checksFailed);
  const header = mergeButton.element().closest("header");
  expect(header?.textContent).not.toContain("A check on the head");
  const controls = [...(header?.querySelectorAll("button") ?? [])];
  expect(controls.map((control) => control.ariaLabel ?? control.textContent)).toEqual([
    "Merge",
    "Move pull request #42 to another lane",
  ]);
  await expect.element(card).not.toBeInTheDocument();
  await expect.element(mergeButton).toHaveAccessibleDescription("A check on the head failed.");
  expect(mergeButton.element()).toHaveProperty("disabled", false);
});

it.each([
  { how: "hover", act: () => userEvent.hover(mergeButton) },
  { how: "keyboard focus", act: tabToMerge },
  // `force`, because the button is `aria-disabled` and Playwright waits for an enabled one.
  { how: "a press", act: () => mergeButton.click({ force: true }) },
])("opens the card on $how, with the whole reason and the run that it names", async ({ act }) => {
  await open(running("run-again"));
  await act();
  await expect
    .element(card)
    .toMatchTextContent("An attempt is running on the task, in run run-again.");
  const link = card.getByRole("link", { name: "fix-ci Running" });
  await expect.element(link).toHaveAttribute("href", expect.stringMatching(/\/runs\/run-again$/u));
  await expect.element(checkAgain).toBeEnabled();
  await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
});

// Catches a reason that is cut, or that runs out of the card, at a long name.
it("wraps a long name in the reason", async () => {
  const branch = "aLongBranchName".repeat(12);
  const reason = `The branch ${branch} conflicts with main.`;
  await open(refusal("merge.conflicts", reason));
  await userEvent.hover(mergeButton);
  const words = card.getByText(reason, { exact: true });
  await expect.element(words).toBeVisible();
  const { scrollWidth, clientWidth } = words.element();
  expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
});

// Catches the palette offering a merge that the server refuses.
it("leaves the refused merge out of the command palette", async () => {
  await open(checksFailed);
  await searchPalette("Merge pull request");
  await expect.element(page.getByText("No matching commands")).toBeVisible();
  await expect.element(mergeOption).not.toBeInTheDocument();
  await userEvent.keyboard("{Escape}");

  fake.mergeCan = allowed;
  await app.queryClient.invalidateQueries({ queryKey: mergeCheckKey });
  await expect.element(mergeButton).toBeEnabled();
  await searchPalette("Merge pull request");
  await expect.element(mergeOption).toBeVisible();
});

it("stays closed when the merge is refused again after it was allowed", async () => {
  await open(checksFailed);
  await tabToMerge();
  await expect.element(card).toBeVisible();
  const answer = async (can: typeof fake.mergeCan) => {
    fake.mergeCan = can;
    await app.queryClient.invalidateQueries({ queryKey: mergeCheckKey });
  };
  await answer(allowed);
  await expect.element(mergeButton).not.toHaveAttribute("aria-disabled");
  await expect.element(card).not.toBeInTheDocument();
  await answer(checksFailed);
  await expect.element(mergeButton).toHaveAttribute("aria-disabled", "true");
  await new Promise((resolve) => setTimeout(resolve, 200));
  await expect.element(card).not.toBeInTheDocument();
});

// Catches a card that closes on the way to its link, and one that a second press closes.
it("stays open under the pointer and after another press, and closes when the pointer leaves", async () => {
  await open(running("run-again"));
  await userEvent.hover(mergeButton);
  await expect.element(card).toBeVisible();
  // A press closes a Base UI popover that has been open for longer than 500 ms.
  await new Promise((resolve) => setTimeout(resolve, 600));
  await mergeButton.click({ force: true });
  await userEvent.hover(checkAgain);
  await new Promise((resolve) => setTimeout(resolve, 400));
  await expect.element(card).toBeVisible();
  await userEvent.hover(page.getByRole("heading", { level: 1 }));
  await expect.element(card).not.toBeInTheDocument();
});

it("links a run that the task page doesn't list by its short ID", async () => {
  await open(running("run_unlisted_1"));
  await userEvent.hover(mergeButton);
  await expect.element(card).toMatchTextContent("in run run_unlisted_1.");
  await expect
    .element(card.getByRole("link", { name: "run_unli" }))
    .toHaveAttribute("href", expect.stringMatching(/\/runs\/run_unlisted_1$/u));
});

it("shows no link for a refusal that names no run", async () => {
  await open(checksFailed);
  await userEvent.hover(mergeButton);
  await expect.element(card).toMatchTextContent("A check on the head failed.");
  await expect.element(card.getByRole("link")).not.toBeInTheDocument();
});

// Catches an error that goes away while the check runs again, when the query has no answer to keep,
// and one that stays after the next check fails for another reason.
it("keeps the error of a failed first check until the next answer or error", async () => {
  await open("failure");
  await userEvent.hover(mergeButton);
  await expect.element(card).toMatchTextContent("Could not check the pull request");
  await expect.element(card).toMatchTextContent("GitHub is unavailable");

  let release = holdChecks();
  fake.mergeFailure = "Rate limit exceeded";
  await checkAgain.click();
  await expect.element(checkAgain).toHaveAttribute("aria-disabled", "true");
  await expect.element(card).toMatchTextContent("GitHub is unavailable");
  release();
  await expect.element(card).toMatchTextContent("Rate limit exceeded");
  await expect.element(card).not.toMatchTextContent("GitHub is unavailable");

  release = holdChecks();
  fake.mergeCan = checksFailed;
  await checkAgain.click();
  await expect.element(checkAgain).toHaveAttribute("aria-disabled", "true");
  await expect.element(card).toMatchTextContent("Rate limit exceeded");
  release();
  await expect.element(card).toMatchTextContent("A check on the head failed.");
  await expect.element(card).not.toMatchTextContent("Rate limit exceeded");
});

it("reads the reason, reaches the link and the action, and closes with Escape by keyboard", async () => {
  await open(running("run-again"));
  await tabToMerge();
  await expect.element(card).toBeVisible();
  await expect.element(mergeButton).toHaveFocus();
  await userEvent.tab();
  await expect.element(card.getByRole("link", { name: "fix-ci Running" })).toHaveFocus();
  await userEvent.tab();
  await expect.element(checkAgain).toHaveFocus();

  // Escape gives the focus back, which doesn't open the card again.
  await userEvent.keyboard("{Escape}");
  await expect.element(card).not.toBeInTheDocument();
  await expect.element(mergeButton).toHaveFocus();
  await new Promise((resolve) => setTimeout(resolve, 200));
  await expect.element(card).not.toBeInTheDocument();
  await userEvent.keyboard("{Enter}");
  await expect.element(card).toBeVisible();
});

it("checks again from the card, which shows the progress and then the new answer", async () => {
  await open(running("run-again"));
  await tabToMerge();
  await userEvent.tab();
  await userEvent.tab();
  expect(fake.mergeChecks).toHaveLength(1);
  expect(spinner()).toBeNull();

  let release = holdChecks();
  fake.mergeCan = checksFailed;
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => fake.mergeChecks).toHaveLength(2);
  expect(fake.mergeChecks[1]).toBe(fake.mergeChecks[0]);
  await expect.element(checkAgain).toHaveAttribute("aria-disabled", "true");
  expect(spinner()?.checkVisibility()).toBe(true);
  await expect.element(card).toMatchTextContent("An attempt is running on the task");
  release();
  await expect.element(card).toMatchTextContent("A check on the head failed.");
  expect(spinner()).toBeNull();
  await expect.element(checkAgain).toHaveFocus();

  // An allowed merge leaves nothing to say: the focus goes to the button, which now merges.
  release = holdChecks();
  fake.mergeCan = allowed;
  await userEvent.keyboard("{Enter}");
  release();
  await expect.element(card).not.toBeInTheDocument();
  await expect.element(mergeButton).not.toHaveAttribute("aria-disabled");
  await expect.element(mergeButton).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByRole("alertdialog")).toMatchTextContent("Merge pull request #42?");
});

it("reads the task again when the pull request has no recorded head", async () => {
  await mount(40);
  await userEvent.hover(mergeButton);
  await expect.element(card).toMatchTextContent("Head not recorded yet");
  fake.tasks.set("40", taskWithChanges());
  await checkAgain.click();
  await expect.element(mergeButton).toBeEnabled();
  expect(fake.mergeChecks).toHaveLength(1);
});

// Catches a card that closes, and drops the keyboard focus, once the task names the head.
it("keeps the card and the focus while a check finds the head and asks about it", async () => {
  await mount(40);
  await tabToMerge();
  await expect.element(card).toMatchTextContent("Head not recorded yet");
  await userEvent.tab();
  await expect.element(checkAgain).toHaveFocus();

  let readTask = () => {};
  fake.taskDelay = new Promise<void>((resolve) => {
    readTask = resolve;
  });
  const release = holdChecks();
  fake.tasks.set("40", taskWithChanges());
  fake.mergeCan = checksFailed;
  await userEvent.keyboard("{Enter}");
  await expect.element(checkAgain).toHaveAttribute("aria-disabled", "true");
  readTask();
  await expect.poll(() => fake.mergeChecks).toHaveLength(1);
  await expect.element(checkAgain).toHaveAttribute("aria-disabled", "true");
  await expect.element(checkAgain).toHaveFocus();
  expect(spinner()?.checkVisibility()).toBe(true);
  release();
  await expect.element(card).toMatchTextContent("A check on the head failed.");
  await expect.element(checkAgain).toHaveFocus();
  await expect.element(checkAgain).not.toHaveAttribute("aria-disabled", "true");
});

it("opens the run's page from the link", async () => {
  await open(running("run-again"));
  await userEvent.hover(mergeButton);
  await card.getByRole("link", { name: "fix-ci Running" }).click();
  await expect.poll(() => app.router.state.location.pathname).toMatch(/\/runs\/run-again$/u);
});
