// @module-tag timing
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { RunningRows } from "~/components/runs/running-rows";
import { RunningSection } from "~/components/runs/running-section";
import { capabilitiesQuery } from "~/lib/configuration/capabilities";
import { capabilitiesFixture } from "~/lib/configuration/fixture";
import { overviewQuery } from "~/lib/overview";
import { runningGroups } from "~/lib/runs/running";
import { runningFixture } from "~/lib/runs/running-fixture";
import { WithRouter } from "~/lib/testing/memory-router";
import "~/index.css";

let host: HTMLDivElement;
let root: Root;
let client: QueryClient;

const card = () => document.querySelector("[data-slot=hover-card-content][data-open]");
const row = (name: RegExp) => page.getByRole("link", { name });
const text = (element: Element | null) =>
  (element?.textContent ?? "").replaceAll(/\s+/gu, " ").trim();
/**
 * Moves the pointer to a row, and stops the clock as the pointer arrives, because a hover can take
 * longer than the card's delay. If the clock is fake before a hover, Vitest advances it meanwhile.
 */
const hoverStill = async (name: RegExp) => {
  vi.useRealTimers();
  await expect.element(row(name)).toBeInTheDocument();
  row(name)
    .element()
    .addEventListener(
      "pointerenter",
      () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }),
      { once: true },
    );
  await userEvent.hover(row(name));
};
/** Polls without moving the fake clock, which each retry otherwise advances by the interval. */
const pollStill = <T,>(read: () => T) => expect.poll(read, { interval: 0 });
/** Waits until a state update that already happened is on the page. */
const rendered = () =>
  new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));

beforeEach(async () => {
  await page.viewport(900, 700);
  const { overview, needs, desk } = runningFixture();
  client = new QueryClient();
  client.setQueryData(overviewQuery().queryKey, overview);
  client.setQueryData(capabilitiesQuery().queryKey, capabilitiesFixture());
  host = document.createElement("div");
  host.style.cssText = "width:262px;height:160px;overflow-y:auto;padding:0 8px;font-size:13px";
  document.body.append(host);
  // Beside the rows. A row that renders under a pointer left by an earlier run starts its delay.
  await userEvent.hover(document.body);
  root = createRoot(host);
  flushSync(() =>
    root.render(
      <QueryClientProvider client={client}>
        <WithRouter>
          <RunningRows groups={runningGroups(overview, needs, desk.running)} openRun="run-2041" />
        </WithRouter>
      </QueryClientProvider>,
    ),
  );
});
afterEach(() => {
  vi.useRealTimers();
  flushSync(() => root.unmount());
  client.clear();
  host.remove();
});

it("names each row by its issue, says its state apart, and marks the open run", async () => {
  await expect
    .element(row(/^#2017 Desktop app: a right-click menu/u))
    .toHaveAccessibleDescription("Approval");
  await expect.element(row(/^#2005/u)).toHaveAccessibleDescription("Failed");
  await expect.element(row(/^nightly-audit$/u)).toHaveAccessibleDescription("Running");
  // The review runs on pull request #2035 of issue #2016.
  await expect
    .element(row(/^#2016 Desktop app: Run again/u))
    .toHaveAttribute("href", "/projects/usine/runs/run-2016");
  await expect
    .element(row(/^#1998/u))
    .toHaveAttribute("href", "/projects/usine/tasks/1998?repository=basaltbytes%2Fusine");
  expect(
    [...host.querySelectorAll("[aria-current=page]")].map((link) => link.getAttribute("href")),
  ).toEqual(["/projects/usine/runs/run-2041"]);
  await expect
    .element(page.getByRole("group", { name: "basaltbytes/website" }).getByRole("link").first())
    .toHaveAccessibleName(/^#87/u);
});

it("opens one card after a delay, which follows the pointer and closes on Escape and on a scroll", async () => {
  await hoverStill(/^#2017/u);
  vi.advanceTimersByTime(349);
  await rendered();
  expect(card()).toBeNull();
  vi.advanceTimersByTime(1);
  await pollStill(() => text(card())).toContain("ready-for-agent added by usine-supervisor");
  const first = card();
  await hoverStill(/^#2005/u);
  await pollStill(() => text(card())).toContain("Out of memory");
  // The open card shows the next row, without a delay. A card that closed and opened again would be
  // another element.
  expect(card()).toBe(first);
  expect(document.querySelectorAll("[data-slot=hover-card-content]")).toHaveLength(1);
  await userEvent.keyboard("{Escape}");
  // Until the closing card is gone.
  await pollStill(() => document.querySelector("[data-slot=hover-card-content]")).toBeNull();

  await hoverStill(/^#2017/u);
  vi.advanceTimersByTime(350);
  await pollStill(card).not.toBeNull();
  host.scrollTop = 40;
  await pollStill(card).toBeNull();
});

it("stays folded after a reload, and opens again", async () => {
  const { overview, needs, desk } = runningFixture();
  const groups = runningGroups(overview, needs, desk.running);
  // A new root has only what the browser saved.
  const load = () => {
    flushSync(() => root.unmount());
    root = createRoot(host);
    flushSync(() =>
      root.render(
        <QueryClientProvider client={client}>
          <WithRouter>
            <RunningSection groups={groups} openRun={undefined} />
          </WithRouter>
        </QueryClientProvider>,
      ),
    );
  };
  localStorage.clear();
  load();
  const header = page.getByRole("button", { name: "Running 9", exact: true });
  await expect.element(row(/^#2017/u)).toBeInTheDocument();
  await header.click();
  await expect.element(row(/^#2017/u)).not.toBeInTheDocument();
  load();
  await expect.element(header).toHaveAttribute("aria-expanded", "false");
  await header.click();
  load();
  await expect.element(row(/^#2017/u)).toBeInTheDocument();
  localStorage.clear();
});
