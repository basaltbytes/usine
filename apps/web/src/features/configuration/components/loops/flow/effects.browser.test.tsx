// @module-tag timing
import { expect, it } from "vitest";
import { commands, page, userEvent } from "vitest/browser";
import {
  dogfoodLoopValue,
  ticketLoopValue,
  triageErrorsValue,
  unlabeledLoopValue,
} from "~/features/configuration/lib/flow/fixture";
import { objectValue } from "~/lib/configuration/json";
import { configuration, flowPage, loopView, store } from "./flow.fixture";

const { open } = flowPage();

const startDev = loopView("usine/start-dev", "github.issue", "developer");
const triageErrors = loopView("usine/triage-errors", "sentry.issue", "developer");

/** A project whose Sentry loop hands the issues that it opens to `start-dev`. */
const handOff = (triage = triageErrorsValue) =>
  store(
    { loops: { "usine/triage-errors": { value: triage, text: "" } } },
    { ...configuration, loops: [triageErrors, startDev], quarantinedLoops: [] },
  );

const waitForCi = "Wait for CI after the agent pushes";

const loopButton = (loop: string) => page.getByRole("button", { name: new RegExp(`^${loop}`) });

const openDrawer = async (loop: string) => {
  await loopButton(loop).click();
  const drawer = page.getByRole("complementary", { name: loop });
  await expect.element(drawer).toBeVisible();
  return drawer;
};

const node = (loop: string) => {
  const element = document.getElementById(`flow-loop-usine/${loop}`)?.closest(".react-flow__node");
  if (!(element instanceof HTMLElement)) throw new Error(`No node for loop ${loop}`);
  return page.elementLocator(element);
};

// Catches a hand-off that the canvas doesn't show: a plugin's loop below the canvas, or on it
// without a line from its outcome to the label that starts the next loop.
it("draws the hand-off from a plugin's loop to the loop that its label starts", async () => {
  await open(handOff());
  await expect.element(loopButton("triage-errors")).toBeVisible();
  const lines = () =>
    [...document.querySelectorAll(".react-flow__edge")]
      .map((edge) => edge.getAttribute("data-id") ?? "")
      .filter((id) => id.endsWith("|ready-for-agent"))
      .sort();
  await expect
    .poll(lines)
    .toEqual([
      "usine/start-dev|trigger|ready-for-agent",
      "usine/triage-errors|opened-issue:real|ready-for-agent",
    ]);
  const row = node("triage-errors").getByRole("listitem");
  await expect.element(row).toMatchTextContent(/^realOpened issue\+ Adds ready-for-agent$/);
  expect(page.getByRole("link", { name: "triage-errors" }).elements()).toEqual([]);
});

// Catches a plugin's loop that the canvas or the drawer presents as an issue loop.
it("names the stream of a loop without an item to label where others name their item", async () => {
  await open(handOff());
  await expect.element(node("start-dev").getByText("Issue", { exact: true })).toBeVisible();
  await expect
    .element(node("triage-errors").getByText("sentry.issue", { exact: true }))
    .toBeVisible();
  expect(node("triage-errors").getByText("Issue", { exact: true }).elements()).toEqual([]);
  const heading = (await openDrawer("triage-errors")).getByRole("heading", {
    name: "triage-errors",
  });
  expect(heading.element().parentElement?.textContent).toBe("triage-errorssentry.issue");
});

// Catches a control that writes `labels` or start labels, which the server refuses on this stream,
// and an effect that the drawer doesn't show.
it("lists the effects of a plugin's loop and offers no label change", async () => {
  await open(handOff());
  const drawer = await openDrawer("triage-errors");
  const effects = drawer.getByRole("region", { name: "github.labels" }).getByRole("listitem");
  await expect.element(effects).toMatchTextContent(/^realOpened issue\+ Adds ready-for-agent$/);
  for (const name of ["Add label changes", "Add outcome", "Choose a label to start on"])
    expect(drawer.getByRole("button", { name }).elements(), name).toEqual([]);
  expect(drawer.getByRole("button", { name: /edit the label changes/ }).elements()).toEqual([]);
  // The row on the canvas opens no editor either.
  expect(page.getByRole("button", { name: /^Label changes of triage-errors/ }).elements()).toEqual(
    [],
  );
});

// Catches a CI policy that the server refuses beside outcomes.
it("offers no wait for CI on a plugin's loop with outcomes", async () => {
  await open(handOff());
  const drawer = await openDrawer("triage-errors");
  await expect.element(drawer.getByRole("checkbox", { name: waitForCi })).toBeDisabled();
  await expect
    .element(drawer.getByText("A loop with outcomes can wait for CI only on pull requests."))
    .toBeVisible();
});

// Catches a CI policy beside the outcomes that an issue loop declares in `labels`, and one in a
// project where no loop can fix a failed run: the server refuses the first and runs no fix for the
// second.
it.each([
  {
    refused: "with outcomes in its label changes",
    labels: {
      _tag: "Some",
      value: { outcomes: { done: { when: "Done.", add: ["ready-to-merge"], remove: [] } } },
    },
    others: [loopView("usine/review-pr", "github.pr", "reviewer")],
    reason: "A loop with outcomes can wait for CI only on pull requests.",
  },
  {
    refused: "in a project without a loop on pull requests",
    labels: { _tag: "Some", value: { onStart: { add: ["agent-in-progress"], remove: [] } } },
    others: [],
    reason: "Waiting for CI needs a loop on pull requests that fixes a failed run.",
  },
])("offers no wait for CI on an issue loop $refused", async ({ labels, others, reason }) => {
  const value = unlabeledLoopValue("usine/start-dev", "github.issue", { labels });
  await open(
    store(
      { loops: { "usine/start-dev": { value, text: "" } } },
      { ...configuration, loops: [startDev, ...others], quarantinedLoops: [] },
    ),
  );
  const drawer = await openDrawer("start-dev");
  await expect.element(drawer.getByRole("checkbox", { name: waitForCi })).toBeDisabled();
  await expect.element(drawer.getByText(reason)).toBeVisible();
});

/** The stored `review-pr` with a condition, and `start-dev` with what a loop on any stream needs. */
const reviewDrafts = {
  ...dogfoodLoopValue("usine/review-pr"),
  trigger: {
    ...objectValue(dogfoodLoopValue("usine/review-pr").trigger),
    if: "!item.isDraft",
  },
};
const movable = unlabeledLoopValue("usine/start-dev", "github.issue", {
  repository: { _tag: "Some", value: "basaltbytes/usine" },
  trigger: {
    on: "github.issue",
    if: "true",
    label: ["ready-for-agent"],
    without: ["needs-design"],
  },
  labels: { _tag: "Some", value: { onStart: { add: ["agent-in-progress"], remove: [] } } },
});

const openSwitchable = () =>
  open(
    store(
      {
        loops: {
          "usine/review-pr": { value: reviewDrafts, text: "" },
          "usine/start-dev": { value: movable, text: "" },
        },
      },
      {
        ...configuration,
        loops: [startDev, loopView("usine/review-pr", "github.pr", "reviewer")],
        quarantinedLoops: [],
      },
    ),
  );

const saveOneLoop = async () => {
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect.element(page.getByRole("status").filter({ hasText: "Saved 1 loop." })).toBeVisible();
  const [write] = await commands.loopFlowWrites();
  return write?.value;
};

// Catches start labels and label changes that stay in a loop without a control to take them out, a
// CI policy that gives this loop a `labels` block, and a fix loop other than the one shown.
it("saves a loop that the drawer switches to a stream without labels as that stream allows", async () => {
  await openSwitchable();
  const drawer = await openDrawer("start-dev");
  await drawer.getByRole("button", { name: "Sentry issue", exact: true }).click();
  await expect.element(drawer.getByText("sentry.issue", { exact: true })).toBeVisible();
  await drawer.getByRole("checkbox", { name: waitForCi }).click();
  const fixLoop = drawer.getByRole("combobox", { name: "Fix loop" });
  await expect.element(fixLoop).toHaveDisplayValue("review-pr");
  expect(fixLoop.getByRole("option").elements()).toHaveLength(1);
  expect(await saveOneLoop()).toEqual({
    ...movable,
    trigger: { on: "sentry.issue", if: "true" },
    ci: { _tag: "Some", value: { fixLoop: "usine/review-pr", timeoutSeconds: 1800 } },
    labels: { _tag: "None" },
  });
});

// Catches a fix loop on issues, which the server never runs when CI fails.
it("offers only loops on pull requests to fix CI", async () => {
  await openSwitchable();
  const drawer = await openDrawer("start-dev");
  await drawer.getByRole("checkbox", { name: waitForCi }).click();
  const options = drawer.getByRole("combobox", { name: "Fix loop" }).getByRole("option");
  await expect.element(options).toHaveTextContent("review-pr");
  expect(options.elements()).toHaveLength(1);
});

/**
 * Opens the drawer of `triage-errors`, gives it a start label on issues, and returns it to its
 * stored stream, which leaves nothing to save.
 */
const enterHiddenLabel = async () => {
  await open(handOff());
  const drawer = await openDrawer("triage-errors");
  const toIssue = () => drawer.getByRole("button", { name: "Issue", exact: true }).click();
  await toIssue();
  await drawer.getByRole("button", { name: "Choose a label to start on" }).click();
  await page.getByRole("menuitem", { name: "needs-design" }).click();
  const chip = drawer.getByRole("button", { name: "Stop starting on needs-design" });
  await expect.element(chip).toBeVisible();
  await drawer.getByRole("button", { name: "Sentry issue", exact: true }).click();
  await expect.element(chip).not.toBeInTheDocument();
  await expect.element(page.getByText("Unsaved changes")).not.toBeInTheDocument();
  return { drawer, toIssue };
};

// Catches a start label that is lost when the loop returns to its stored stream, where nothing is
// left to save: the loop then runs on every issue.
it("keeps a start label entered on another stream when the drawer returns to it", async () => {
  const { toIssue } = await enterHiddenLabel();
  await toIssue();
  expect(await saveOneLoop()).toEqual({
    ...triageErrorsValue,
    trigger: { on: "github.issue", if: "true", label: ["needs-design"] },
  });
});

// Catches a rename that misses a start label of a loop without a change to save.
it("renames a start label that only another stream shows", async () => {
  const { drawer, toIssue } = await enterHiddenLabel();
  await userEvent.keyboard("{Escape}");
  await page.getByRole("button", { name: "Fit the flow in view" }).click();
  await page.getByRole("button", { name: /^needs-design/ }).click();
  await page.getByRole("textbox", { name: "Name" }).fill("needs-plan");
  await page.getByRole("button", { name: "Done" }).click();
  await openDrawer("triage-errors");
  await toIssue();
  await expect
    .element(drawer.getByRole("button", { name: "Stop starting on needs-plan" }))
    .toBeVisible();
});

const blocked = (label: string) => ({
  _tag: "Some",
  value: {
    ...objectValue(objectValue(dogfoodLoopValue("usine/review-pr").labels).value),
    onBlocked: { add: [label], remove: [] },
  },
});

// Catches a rename that looks for the label in the loop as it was before another member's change:
// Save then deletes the declaration of a label that the loop still adds.
it.each([
  { form: "label changes", changed: (label: string) => ({ labels: blocked(label) }) },
  {
    form: "an effect",
    changed: (label: string) => ({
      effects: [{ use: "github.labels", on: ["blocked"], with: { add: [label] } }],
    }),
  },
])("renames a label that another member added in $form", async ({ changed }) => {
  await openSwitchable();
  const review = await openDrawer("review-pr");
  const wait = review.getByRole("checkbox", { name: waitForCi });
  await wait.click();
  await expect.element(page.getByText("Unsaved changes")).toBeVisible();
  await wait.click();
  await expect.element(page.getByText("Unsaved changes")).not.toBeInTheDocument();
  const elsewhere = await fetch(
    `/api/configuration/entities/loop/${encodeURIComponent("usine/review-pr")}`,
    {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        value: { ...reviewDrafts, ...changed("needs-design") },
        expected: 7,
      }),
    },
  );
  expect(elsewhere.ok).toBe(true);
  await userEvent.keyboard("{Escape}");
  // Saving another loop reads every loop again.
  const start = await openDrawer("start-dev");
  await start.getByRole("spinbutton", { name: "Cycle limit" }).fill("5");
  await saveOneLoop();
  await userEvent.keyboard("{Escape}");
  await expect
    .element(node("review-pr").getByRole("listitem").filter({ hasText: "Blocked" }))
    .toMatchTextContent(/needs-design/);
  await page.getByRole("button", { name: "Fit the flow in view" }).click();
  await page.getByRole("button", { name: /^needs-design/ }).click();
  await page.getByRole("textbox", { name: "Name" }).fill("needs-plan");
  await page.getByRole("button", { name: "Done" }).click();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect
    .element(page.getByRole("status").filter({ hasText: "Saved 2 loops and 1 label." }))
    .toBeVisible();
  const writes = await commands.loopFlowWrites();
  expect(writes.filter(({ loop }) => loop === "usine/review-pr").at(-1)?.value).toEqual({
    ...reviewDrafts,
    ...changed("needs-plan"),
  });
});

// Catches a look at another stream that erases which pull requests the loop runs on.
it("keeps a loop's labels when the drawer switches its stream away and back", async () => {
  await openSwitchable();
  const drawer = await openDrawer("review-pr");
  await drawer.getByRole("spinbutton", { name: "Cycle limit" }).fill("5");
  await drawer.getByRole("button", { name: "Sentry issue", exact: true }).click();
  await expect.element(drawer.getByText("sentry.issue", { exact: true })).toBeVisible();
  await drawer.getByRole("button", { name: "Pull request", exact: true }).click();
  await expect
    .element(drawer.getByRole("button", { name: "Stop starting on ready-for-review" }))
    .toBeVisible();
  expect(await saveOneLoop()).toEqual({ ...reviewDrafts, maxCycles: 5 });
});

// Catches a label that comes back under the name that its declaration no longer has.
it("renames a label in a loop while the drawer has it on a stream without labels", async () => {
  await openSwitchable();
  const drawer = await openDrawer("review-pr");
  await drawer.getByRole("button", { name: "Sentry issue", exact: true }).click();
  await userEvent.keyboard("{Escape}");
  await page.getByRole("button", { name: "Fit the flow in view" }).click();
  await page.getByRole("button", { name: /^ready-for-review/ }).click();
  await page.getByRole("textbox", { name: "Name" }).fill("review-me");
  await page.getByRole("button", { name: "Done" }).click();
  await openDrawer("review-pr");
  await drawer.getByRole("button", { name: "Pull request", exact: true }).click();
  await expect
    .element(drawer.getByRole("button", { name: "Stop starting on review-me" }))
    .toBeVisible();
});

// Catches a stream whose events carry labels that Flow presents as issues, with a stream choice and
// label changes that the server refuses.
it("offers only start labels on a stream whose events carry labels but have no item", async () => {
  const ticket = loopView("usine/answer-ticket", "ticket.opened", "developer");
  await open(
    store(
      { loops: { "usine/answer-ticket": { value: ticketLoopValue, text: "" } } },
      { ...configuration, loops: [ticket], quarantinedLoops: [] },
    ),
  );
  await expect
    .element(node("answer-ticket").getByText("ticket.opened", { exact: true }))
    .toBeVisible();
  const drawer = await openDrawer("answer-ticket");
  await expect
    .element(drawer.getByRole("button", { name: "Choose a label to start on" }))
    .toBeVisible();
  expect(drawer.getByText("Issue", { exact: true }).elements()).toEqual([]);
  for (const name of ["Add label changes", "Pull request", "Sentry issue"])
    expect(drawer.getByRole("button", { name, exact: true }).elements(), name).toEqual([]);
  expect(drawer.getByRole("checkbox", { name: /^Wait for CI/ }).elements()).toEqual([]);
});

// Catches an effect's label that the editor offers to take out, and an editor for an outcome that
// `labels` doesn't declare: both would change nothing.
it("shows what an effect changes without a control that edits it", async () => {
  const value = unlabeledLoopValue("usine/start-dev", "github.issue", {
    labels: { _tag: "Some", value: { onStart: { add: ["agent-in-progress"], remove: [] } } },
    outcomes: { done: { when: "Done." } },
    effects: [
      {
        use: "github.labels",
        on: ["start"],
        with: { add: ["needs-design"], remove: ["review-passed"] },
      },
      { use: "github.labels", on: ["outcome.done"], with: { add: ["ready-to-merge"] } },
    ],
  });
  await open(
    store(
      { loops: { "usine/start-dev": { value, text: "" } } },
      { ...configuration, loops: [startDev], quarantinedLoops: [] },
    ),
  );
  await page.getByRole("button", { name: /^Label changes of start-dev when an attempt/ }).click();
  const editor = page.getByRole("dialog");
  await expect.element(editor.getByText("needs-design")).toBeVisible();
  await expect
    .element(editor.getByRole("button", { name: "Stop adding agent-in-progress" }))
    .toBeVisible();
  await expect.element(editor.getByText("review-passed")).toBeVisible();
  for (const name of ["Stop adding needs-design", "Stop removing review-passed"])
    expect(editor.getByRole("button", { name }).elements(), name).toEqual([]);
  await userEvent.keyboard("{Escape}");
  const drawer = await openDrawer("start-dev");
  await expect.element(drawer.getByRole("button", { name: /^At start: edit/ })).toBeVisible();
  await expect.element(drawer.getByText("done", { exact: true }).first()).toBeVisible();
  expect(page.getByRole("button", { name: /ends with done/ }).elements()).toEqual([]);
});

// Catches a node that says "No label changes" over an effect without a row, and a rename that misses
// a label that only such an effect removes.
it("renames a label that a loop only removes when a run fails", async () => {
  const value = unlabeledLoopValue("usine/start-dev", "github.issue", {
    effects: [{ use: "github.labels", on: ["failed"], with: { remove: ["needs-design"] } }],
  });
  await open(
    store(
      { loops: { "usine/start-dev": { value, text: "" } } },
      { ...configuration, loops: [startDev], quarantinedLoops: [] },
    ),
  );
  await expect.element(loopButton("start-dev")).toBeVisible();
  expect(node("start-dev").getByText("No label changes").elements()).toEqual([]);
  await page.getByRole("button", { name: "Fit the flow in view" }).click();
  await page.getByRole("button", { name: /^needs-design/ }).click();
  await page.getByRole("textbox", { name: "Name" }).fill("needs-plan");
  await page.getByRole("button", { name: "Done" }).click();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect.element(page.getByRole("status").filter({ hasText: /^Saved 1 loop/ })).toBeVisible();
  const [write] = await commands.loopFlowWrites();
  expect(write?.value).toMatchObject({ effects: [{ with: { remove: ["needs-plan"] } }] });
});

// Catches an issue loop without labels on the canvas, one that leaves it, with its open drawer, while
// the member edits it, and a canvas that goes with its last loop, though it declares the labels.
it("lists an issue loop without labels below the canvas once the change is saved", async () => {
  const value = unlabeledLoopValue("usine/start-dev", "github.issue", {
    labels: { _tag: "Some", value: { onStart: { add: ["agent-in-progress"], remove: [] } } },
  });
  await open(
    store(
      { loops: { "usine/start-dev": { value, text: "" } } },
      { ...configuration, loops: [startDev], quarantinedLoops: [] },
    ),
  );
  await openDrawer("start-dev");
  await page.getByRole("button", { name: /^At start: edit the label changes/ }).click();
  await page.getByRole("button", { name: "Stop adding agent-in-progress" }).click();
  await expect.element(page.getByText("Unsaved changes")).toBeVisible();
  await expect.element(page.getByRole("complementary", { name: "start-dev" })).toBeVisible();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect
    .element(page.getByRole("listitem").filter({ hasText: "start-dev" }))
    .toHaveTextContent("start-devgithub.issue");
  await expect.element(loopButton("start-dev")).not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "New label", exact: true })).toBeVisible();
});

// Catches a rename that Save writes to the loop that starts on the label and not to the effect that
// adds it, which breaks the hand-off.
it("renames a label in the effect that adds it, in the same save", async () => {
  await open(handOff());
  await page.getByRole("button", { name: /^ready-for-agent/ }).click();
  await page.getByRole("textbox", { name: "Name" }).fill("agent-ready");
  await page.getByRole("button", { name: "Done" }).click();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect
    .element(page.getByRole("status").filter({ hasText: "Saved 2 loops, 1 label, and the lanes." }))
    .toBeVisible();
  const writes = await commands.loopFlowWrites();
  expect(writes.find(({ loop }) => loop === "usine/triage-errors")?.value).toMatchObject({
    effects: [{ with: { target: "opened_issue", add: ["agent-ready"] } }],
  });
});
