// @module-tag timing
import { expect, it } from "vitest";
import { page, type Locator } from "vitest/browser";
import { triageErrorsValue } from "~/features/configuration/lib/flow/fixture";
import { configuration, flowPage, loopView, store } from "./flow.fixture";

const { mount, open } = flowPage();

// Catches a loop on a plugin's stream that the canvas draws as an issue loop, or that is missing.
it("shows a loop on a stream without labels below the canvas, with its stream and state", async () => {
  const sentry = { ...loopView("usine/triage-errors", "sentry.issue", "developer"), paused: true };
  await open(store({}, { ...configuration, loops: [sentry], quarantinedLoops: [] }));
  const only = page.getByRole("listitem").filter({ hasText: "triage-errors" });
  await expect.element(only).toHaveTextContent("triage-errorssentry.issuepaused");
  expect(page.getByText("No loops in this project").elements()).toEqual([]);
  expect(page.getByText("Schedule loops").elements()).toEqual([]);
  expect(page.getByText("Issue", { exact: true }).elements()).toEqual([]);
});

it("shows issue, schedule, and plugin loops together", async () => {
  const sentry = loopView("usine/triage-errors", "sentry.issue", "developer");
  await mount(store({}, { ...configuration, loops: [...configuration.loops, sentry] }));
  await expect.element(page.getByRole("button", { name: /^start-dev/ })).toBeVisible();
  await expect.element(page.getByRole("link", { name: "weekly-audit" })).toBeVisible();
  await expect.element(page.getByRole("link", { name: "triage-errors" })).toBeVisible();
  await expect.element(page.getByText("sentry.issue", { exact: true })).toBeVisible();
});

// Catches a node or a loop below the canvas without the mark of where its items come from, or with
// the mark of another tool.
it("marks where the items of each label and loop come from", async () => {
  const loops = [
    ...configuration.loops,
    loopView("usine/triage-errors", "sentry.issue", "developer"),
    loopView("usine/count-errors", "sentry.issue", "developer"),
    loopView("usine/close-tickets", "ticket.opened", "developer"),
  ];
  const overrides = { "usine/triage-errors": { value: triageErrorsValue, text: "" } };
  await mount(store({ loops: overrides }, { ...configuration, loops }));
  const marks = (place: Locator) =>
    ["GitHub", "Sentry", "Schedule"].filter(
      (name) => place.getByRole("img", { name, exact: true }).elements().length === 1,
    );
  for (const [name, mark] of [
    ["ready-for-agent", "GitHub"],
    ["start-dev", "GitHub"],
    ["review-pr", "GitHub"],
    ["triage-errors", "Sentry"],
  ] as const)
    expect(marks(page.getByRole("button", { name: new RegExp(`^${name}`) })), name).toEqual([mark]);
  const below = (name: string) => page.getByRole("listitem").filter({ hasText: name });
  expect(marks(below("weekly-audit"))).toEqual(["Schedule"]);
  expect(marks(below("count-errors"))).toEqual(["Sentry"]);
  expect(marks(below("close-tickets"))).toEqual([]);
});
