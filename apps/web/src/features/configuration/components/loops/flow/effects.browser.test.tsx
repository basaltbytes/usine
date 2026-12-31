// @module-tag timing
import { expect, it } from "vitest";
import { commands, page } from "vitest/browser";
import {
  dogfoodLoopValue,
  triageErrorsValue,
  unlabeledLoopValue,
} from "~/features/configuration/lib/flow/fixture";
import { seedViews } from "~/features/projects/views-fixture";
import { configuration, flowPage, loopView, store } from "./flow.fixture";

const { open } = flowPage(seedViews);

const startDev = loopView("usine/start-dev", "github.issue", "developer");
const triageErrors = loopView("usine/triage-errors", "sentry.issue", "developer");

/** A project whose Sentry loop hands the issues that it opens to `start-dev`. */
const handOff = (triage = triageErrorsValue) =>
  store(
    { loops: { "usine/triage-errors": { value: triage, text: "" } } },
    { ...configuration, loops: [triageErrors, startDev], quarantinedLoops: [] },
  );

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

// Catches the CI setting that gives a loop without an item to label a `labels` block.
it("turns on waiting for CI on a plugin's loop without declaring labels", async () => {
  await open(handOff());
  const drawer = await openDrawer("triage-errors");
  await drawer.getByRole("checkbox", { name: "Wait for CI after the agent pushes" }).click();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect.element(page.getByRole("status").filter({ hasText: "Saved 1 loop." })).toBeVisible();
  const [write] = await commands.loopFlowWrites();
  expect(write?.value).toMatchObject({ ci: { _tag: "Some" }, labels: { _tag: "None" } });
});

// Catches start labels and label changes that stay in a loop without a control to take them out.
it("drops the labels of a loop that the drawer switches to a stream without them", async () => {
  await open(handOff());
  const drawer = await openDrawer("start-dev");
  await drawer.getByRole("button", { name: "Sentry issue", exact: true }).click();
  await expect.element(drawer.getByText("sentry.issue", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect.element(page.getByRole("status").filter({ hasText: "Saved 1 loop." })).toBeVisible();
  const [write] = await commands.loopFlowWrites();
  expect(write?.value).toMatchObject({ labels: { _tag: "None" } });
  expect(write?.value).toHaveProperty("trigger", { on: "sentry.issue" });
});

// Catches an effect's label that the editor offers to take out, which would change nothing.
it("shows an effect's label in a row's editor without a button that takes it out", async () => {
  const value = {
    ...dogfoodLoopValue("usine/start-dev"),
    effects: [{ use: "github.labels", on: ["start"], with: { add: ["needs-design"] } }],
  };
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
  expect(editor.getByRole("button", { name: "Stop adding needs-design" }).elements()).toEqual([]);
});

// Catches an issue loop without labels on the canvas, and one that leaves it, with its open drawer,
// while the member edits it.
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
