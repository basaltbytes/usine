// @module-tag timing
import { expect, it } from "vitest";
import { page } from "vitest/browser";
import { seedViews } from "~/features/projects/views-fixture";
import { configuration, flowPage, loopView, store } from "./flow.fixture";

const { mount, open } = flowPage(seedViews);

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
