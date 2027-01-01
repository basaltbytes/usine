// @module-tag timing
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RunDetailView, RunView } from "@usine/api/run";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import {
  headerFixture,
  headerRunId,
  type HeaderState,
  headerStates,
} from "~/components/runs/header/fixture";
import { RunHeader } from "~/components/runs/header/header";
import { TextTooltipProvider } from "~/components/text-tooltip";
import { capabilitiesQuery } from "~/lib/configuration/capabilities";
import { capabilitiesFixture } from "~/lib/configuration/fixture";
import { WithRouter } from "~/lib/testing/memory-router";
import { tooltipText } from "~/lib/testing/tooltip";
import "~/index.css";

let host: HTMLDivElement;
let root: Root;
let client: QueryClient;
let requests: Array<string>;
const network = globalThis.fetch;

beforeEach(async () => {
  await page.viewport(1200, 800);
  requests = [];
  // Every action stays in flight, so that a test sees what the header shows meanwhile.
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.origin);
    if (!url.pathname.startsWith("/api/runs/")) return network(input, init);
    requests.push(url.pathname.split("/").at(-1) ?? "");
    return new Promise<Response>(() => {});
  };
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(capabilitiesQuery().queryKey, capabilitiesFixture());
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  client.clear();
  host.remove();
  globalThis.fetch = network;
  vi.restoreAllMocks();
});

type Shown = {
  readonly placement?: "page" | "drawer";
  readonly long?: boolean;
  readonly change?: (detail: RunDetailView) => RunDetailView;
  readonly showTrigger?: () => void;
};

const show = (
  state: HeaderState,
  {
    placement = "page",
    long = false,
    change = (detail) => detail,
    showTrigger = () => {},
  }: Shown = {},
) => {
  const { detail, overview } = headerFixture(state, { long });
  flushSync(() =>
    root.render(
      <QueryClientProvider client={client}>
        <WithRouter>
          <TextTooltipProvider>
            <RunHeader
              detail={change(detail)}
              overview={overview}
              placement={placement}
              shared={false}
              onEdit={() => {}}
              openRun={() => {}}
              showTrigger={showTrigger}
            />
          </TextTooltipProvider>
        </WithRouter>
      </QueryClientProvider>,
    ),
  );
};

const menu = page.getByRole("button", { name: "More actions", exact: true });
const entry = (name: string) => page.getByRole("menuitem", { name, exact: true });
const text = (element: Element) => (element.textContent ?? "").replaceAll(/\s+/gu, " ").trim();
/** Returns the texts of the buttons that are on screen, without the menu. */
const buttons = () =>
  [...host.querySelectorAll("[role=group] > :not([aria-haspopup=menu])")].map(text);
const entries = () => [...document.querySelectorAll("[role=menuitem]")].map(text);

it.each([
  ["running", "Running 22m boat-pool start-dev claude-opus-5-6 High 265.9k tokens", []],
  ["second", "Running 14m boat-pool start-dev claude-opus-5-6 High 265.9k tokens", []],
  [
    "approval",
    "Waiting for approval ready-for-agent added by usine-supervisor start-dev claude-opus-5-6 High",
    ["Approve"],
  ],
  ["ci", "Waiting for CI 22m boat-pool start-dev claude-opus-5-6 High 265.9k tokens", ["PR #2048"]],
  ["reconnecting", "Reconnecting 22m boat-pool start-dev claude-opus-5-6 High 265.9k tokens", []],
  [
    "failed",
    "Failed 22m Out of memory boat-pool start-dev claude-opus-5-6 High 265.9k tokens",
    ["Edit and retry", "Retry"],
  ],
  [
    "succeeded",
    "Succeeded 22m boat-pool start-dev claude-opus-5-6 High 265.9k tokens",
    ["PR #2048"],
  ],
  [
    "canceled",
    "Canceled 22m boat-pool start-dev claude-opus-5-6 High 265.9k tokens",
    ["Run again"],
  ],
  [
    "scheduled",
    "Running 6m boat-pool Every day at 15:50 claude-sonnet-5-6 Medium 265.9k tokens",
    [],
  ],
  ["review", "Running 4m boat-pool #2035 review-pr gpt-5.6-sol High 265.9k tokens", []],
] as const)("shows the facts and the buttons of a run that is %s", async (state, facts, shown) => {
  show(state);
  await expect.element(menu).toBeVisible();
  const line = [...host.querySelectorAll("[data-slot=run-header] > div:nth-child(2) > *")];
  expect(
    line
      .map((fact) =>
        // The state's word and time are apart by a gap, not a space.
        [...fact.querySelectorAll("span")].length > 0 &&
        fact.matches("[data-slot=hover-card-trigger]")
          ? [...fact.children].map(text).filter(Boolean).join(" ")
          : text(fact),
      )
      .join(" "),
  ).toBe(facts);
  expect(buttons()).toEqual(shown);
  expect(text(host.querySelector("h1") ?? host)).toBe(
    state === "scheduled"
      ? "nightly-audit"
      : state === "review"
        ? "#2016 Desktop app: Run again replaces another run that is still in progress"
        : "#2041 macOS: Restart to update installs the new desktop app and doesn't start it",
  );
});

it("lists in the menu what the state offers and no button has, with Cancel run last", async () => {
  const offered = {
    running: ["Open #2041 on GitHub", "Copy run ID03c77952", "Cancel run"],
    second: ["Open #2041 on GitHub", "Copy run ID03c77952", "Cancel run"],
    approval: ["Open #2041 on GitHub", "Copy run ID03c77952", "Cancel run"],
    ci: ["Open #2041 on GitHub", "Open pull request #2048", "Copy run ID03c77952", "Cancel run"],
    reconnecting: ["Open #2041 on GitHub", "Copy run ID03c77952", "Cancel run"],
    failed: ["Mark resolved", "Open #2041 on GitHub", "Copy run ID03c77952"],
    succeeded: [
      "Run again",
      "Edit and run again",
      "Open #2041 on GitHub",
      "Open pull request #2048",
      "Copy run ID03c77952",
    ],
    canceled: ["Edit and run again", "Open #2041 on GitHub", "Copy run ID03c77952"],
    scheduled: ["Copy run ID03c77952", "Cancel run"],
    review: [
      "Open #2016 on GitHub",
      "Open pull request #2035",
      "Copy run ID03c77952",
      "Cancel run",
    ],
  } satisfies Record<HeaderState, ReadonlyArray<string>>;
  for (const state of headerStates) {
    show(state);
    await menu.click();
    await expect.poll(entries, { message: state }).toEqual(offered[state]);
    await userEvent.keyboard("{Escape}");
    await expect.poll(entries).toEqual([]);
  }
});

it("cancels only on a second, separate press, and shows the progress in place of the state", async () => {
  show("running");
  await menu.click();
  await entry("Cancel run").click();
  await expect.element(entry("Confirm cancel")).toBeVisible();
  expect(requests).toEqual([]);

  // Escape closes the menu, which opens again with the question withdrawn.
  await userEvent.keyboard("{Escape}");
  await expect.poll(entries).toEqual([]);
  await menu.click();
  await expect.element(entry("Cancel run")).toBeVisible();

  // The mouse leaving the menu withdraws it too, and the menu stays open.
  await entry("Cancel run").click();
  await expect.element(entry("Confirm cancel")).toBeVisible();
  // The page under the open menu takes no pointer, so the hover doesn't wait for it to.
  await userEvent.hover(page.getByRole("heading", { level: 1 }), { force: true });
  await expect.element(entry("Cancel run")).toBeVisible();

  await entry("Cancel run").dblClick();
  await expect.element(entry("Confirm cancel")).toBeVisible();
  expect(requests).toEqual([]);

  // A second click, later than a double click.
  await new Promise((resolve) => setTimeout(resolve, 600));
  await entry("Confirm cancel").click();
  await expect.poll(() => requests).toEqual(["cancel"]);
  await expect.poll(entries).toEqual([]);
  await expect.element(page.getByText("Canceling…", { exact: true })).toBeVisible();
  await expect.element(page.getByText("Running", { exact: true })).not.toBeInTheDocument();
  await expect.element(menu).toBeDisabled();
});

it("asks and cancels from the keyboard, and a key held down doesn't answer", async () => {
  show("running");
  menu.element().focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(entry("Cancel run")).toBeVisible();
  await userEvent.keyboard("{End}");
  await userEvent.keyboard("{Enter>5/}");
  await expect.element(entry("Confirm cancel")).toHaveFocus();
  expect(requests).toEqual([]);
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => requests).toEqual(["cancel"]);
});

it("copies the whole run ID, and says so only when the system took it", async () => {
  const write = vi.spyOn(navigator.clipboard, "writeText").mockRejectedValueOnce(new Error("No"));
  show("running");
  await menu.click();
  await page.getByRole("menuitem", { name: /^Copy run ID/u }).click();
  await expect.poll(() => write.mock.calls.length).toBe(1);
  await expect.element(page.getByRole("menuitem", { name: /^Copy run ID/u })).toBeVisible();

  write.mockResolvedValue(undefined);
  await page.getByRole("menuitem", { name: /^Copy run ID/u }).click();
  await expect.element(entry("Copied")).toBeVisible();
  expect(write).toHaveBeenLastCalledWith(headerRunId);
  await expect.element(page.getByRole("menuitem", { name: /^Copy run ID/u })).toBeVisible();
});

it("opens the state's card on focus, with the time of all attempts and the price", async () => {
  show("second");
  await userEvent.tab();
  await userEvent.tab();
  const state = page.getByRole("button", { name: /^Running/u });
  await expect.element(state).toHaveFocus();
  const card = () => document.querySelector("[data-slot=hover-card-content]");
  await expect.poll(card).not.toBeNull();
  const rows = [...(card()?.querySelectorAll("dt") ?? [])].map((name) => [
    text(name),
    text(name.nextElementSibling ?? name),
  ]);
  expect(rows).toContainEqual(["Total time", "22m"]);
  expect(rows).toContainEqual(["Tokens", "265.9k $4.12"]);
  expect(rows.map(([name]) => name)).not.toContain("Attempt");
  await userEvent.keyboard("{Escape}");
  await expect.poll(card).toBeNull();
});

it("opens the state's card on a press, and closes it on a press outside, on Escape, and when the mouse leaves", async () => {
  show("running");
  const state = page.getByRole("button", { name: /^Running/u });
  const card = () => document.querySelector("[data-slot=hover-card-content][data-open]");
  // A touch ends in a click, without the hover and the focus that also open the card.
  const press = () => host.querySelector<HTMLElement>("[data-slot=hover-card-trigger]")?.click();
  await expect.element(state).toBeVisible();
  press();
  await expect
    .poll(() => text(card() ?? host.ownerDocument.createElement("p")))
    .toContain("Worker");
  await userEvent.click(page.getByRole("heading", { level: 1 }));
  await expect.poll(card).toBeNull();
  press();
  await expect.poll(card).not.toBeNull();
  await userEvent.keyboard("{Escape}");
  await expect.poll(card).toBeNull();
  await userEvent.click(state);
  await expect.poll(card).not.toBeNull();
  await userEvent.hover(page.getByRole("button", { name: "More actions" }));
  await expect.poll(card).toBeNull();
});

it("shows only the first button in the drawer, and the others in the menu, without the tokens", async () => {
  const { Sheet, SheetContent } = await import("~/components/ui/sheet");
  const { detail, overview } = headerFixture("failed");
  flushSync(() =>
    root.render(
      <QueryClientProvider client={client}>
        <WithRouter>
          <TextTooltipProvider>
            <Sheet open modal={false}>
              <SheetContent side="right" overlay={false} showCloseButton={false}>
                <RunHeader
                  detail={detail}
                  overview={overview}
                  placement="drawer"
                  shared={false}
                  onEdit={() => {}}
                  openRun={() => {}}
                  showTrigger={() => {}}
                />
              </SheetContent>
            </Sheet>
          </TextTooltipProvider>
        </WithRouter>
      </QueryClientProvider>,
    ),
  );
  const drawer = page.getByRole("dialog", { name: /^#2041 macOS: Restart to update/u });
  await expect.element(drawer.getByRole("button", { name: "Retry", exact: true })).toBeVisible();
  await expect
    .element(drawer.getByRole("button", { name: "Edit and retry" }))
    .not.toBeInTheDocument();
  await expect.element(drawer.getByText("tokens")).not.toBeInTheDocument();
  await menu.click();
  await expect
    .poll(entries)
    .toEqual(["Edit and retry", "Mark resolved", "Open #2041 on GitHub", "Copy run ID03c77952"]);
  // Escape closes the menu alone.
  await userEvent.keyboard("{Escape}");
  await expect.poll(entries).toEqual([]);
  await expect.element(drawer).toBeVisible();
});

it("opens the trigger from the reason, and explains a failure in its tooltip", async () => {
  const showTrigger = vi.fn();
  show("approval", { showTrigger });
  await page.getByRole("button", { name: "ready-for-agent added by usine-supervisor" }).click();
  expect(showTrigger).toHaveBeenCalledOnce();
  show("failed");
  expect(await tooltipText(page.getByText("Out of memory", { exact: true }))).toContain(
    "8192 MiB memory limit",
  );
});

it("shows a title in a tooltip only when it is cut", async () => {
  host.style.width = "560px";
  show("failed", { long: true });
  const title = page.getByRole("heading", { level: 1 });
  await expect.poll(() => title.element().getBoundingClientRect().height).toBe(56);
  expect(await tooltipText(title)).toMatch(/closed from the menu bar$/u);
  host.style.width = "1100px";
  show("failed");
  await expect.poll(() => title.element().getBoundingClientRect().height).toBe(28);
  await userEvent.hover(title);
  await new Promise((resolve) => setTimeout(resolve, 700));
  expect(document.querySelector("[data-slot=tooltip-content][data-open]")).toBeNull();
});

it("names a paused loop after its name", async () => {
  show("running", {
    change: (detail) =>
      RunDetailView.make({
        ...detail,
        run: RunView.make({ ...detail.run, loopPaused: true }),
      }),
  });
  await expect.element(page.getByText("start-dev, paused", { exact: true })).toBeVisible();
});
