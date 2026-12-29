// @module-tag timing
import { keyboardTooltipText, tooltipText } from "~/lib/testing/tooltip";
import { ContextUsage } from "@usine/core/agent/session";
import { Succeeded } from "@usine/core/conversation";
import { afterEach, beforeEach, expect, it } from "vitest";
import { page } from "vitest/browser";
import {
  conversationBrowser,
  type ConversationBrowser,
  visitAsOperator,
} from "~/components/conversations/browser-fixture";
import { invalidateChanges } from "~/lib/changes";
import {
  ada,
  answered,
  computerView,
  conversationId,
  conversationNotice,
  conversationOf,
  reportedUsage,
  running,
} from "~/lib/conversations/fixture";
import "~/index.css";

let browser: ConversationBrowser;

const visit = () => visitAsOperator(browser, `/tokens?conversation=${conversationId}`);

const panel = () => page.getByRole("dialog");
const composer = () => page.getByRole("textbox", { name: "Message" });

beforeEach(async () => {
  await page.viewport(1280, 900);
  browser = conversationBrowser();
});

afterEach(() => browser.close());

/**
 * Serves two turns; the second runs without a usage report, or has ended with `context`. Then
 * serves the turns `later`.
 */
const serveContext = (context?: ContextUsage, later: Parameters<typeof conversationOf>[0] = []) => {
  const followUp = { turn: "t-2", member: ada, text: "What next?", minute: 3 };
  browser.server.conversations.set(
    conversationId,
    conversationOf([
      {
        turn: "t-1",
        member: ada,
        text: "Why?",
        minute: 1,
        state: Succeeded.make({ ...answered(1), usage: reportedUsage(14567) }),
      },
      context === undefined
        ? { ...followUp, state: running(3) }
        : {
            ...followUp,
            state: Succeeded.make({ ...answered(3), usage: reportedUsage(18000, 1, { context }) }),
          },
      ...later,
    ]),
  );
};
const contextRing = () => panel().getByRole("progressbar", { name: "Context window" });

it("names the context window ring and gives its token counts on hover and keyboard focus", async () => {
  serveContext(ContextUsage.make({ used: 12345, window: 200000 }));
  await visit();
  const detail = "12,345 of 200,000 tokens in the context window";
  await expect.element(contextRing()).toHaveAttribute("aria-valuetext", detail);
  expect(await tooltipText(contextRing())).toBe(detail);
  expect(await keyboardTooltipText(contextRing())).toBe(detail);
});

it("keeps the last report in the context window ring on a phone while the next turn runs", async () => {
  await page.viewport(375, 740);
  serveContext(ContextUsage.make({ used: 120000, window: 200000 }), [
    { turn: "t-3", member: ada, text: "Check again.", minute: 5, state: running(5) },
  ]);
  await visit();
  await expect.element(panel().getByRole("button", { name: "Stop" })).toBeVisible();
  const detail = "120,000 of 200,000 tokens in the context window";
  await expect.element(contextRing()).toHaveAttribute("aria-valuetext", detail);
  await expect.element(contextRing()).toHaveAttribute("aria-valuenow", "120000");
  expect(await tooltipText(contextRing())).toBe(detail);
  await expect.element(panel().getByRole("button", { name: "Stop" })).toBeVisible();
});

it.each([
  { screen: "desktop", width: 1280, place: "Instance" },
  { screen: "desktop", width: 1280, place: "MacBook Pro" },
  { screen: "phone", width: 375, place: "Instance" },
  { screen: "phone", width: 375, place: "MacBook Pro" },
])(
  "adds the context window ring beside the send button on a $screen with $place chosen, without moving the composer",
  async ({ width, place }) => {
    await page.viewport(width, 740);
    browser.server.computers = [computerView];
    serveContext();
    await visit();
    const runsOn = panel().getByRole("combobox", { name: "Runs on" });
    if (place !== "Instance") {
      await runsOn.click();
      await page.getByRole("option", { name: new RegExp(place, "u") }).click();
      await expect.element(panel().getByRole("combobox", { name: "Model" })).toBeVisible();
    }
    await composer().fill("Check again.");
    const box = (element: Element | null | undefined) => {
      if (element === null || element === undefined) throw new Error("The element is missing.");
      const { top, bottom, left, right, height } = element.getBoundingClientRect();
      return { top, bottom, left, right, height };
    };
    const send = panel().getByRole("button", { name: "Send" });
    const layout = () => ({
      form: box(composer().element().closest("form")),
      hint: box(panel().getByText("Enter to send, Shift+Enter for a new line").element()),
      runsOn: box(runsOn.element()),
      send: box(send.element()),
    });
    await expect.element(send).toBeVisible();
    await expect.element(runsOn.getByText(place)).toBeVisible();
    const before = layout();
    await expect.element(contextRing()).not.toBeInTheDocument();

    serveContext(ContextUsage.make({ used: 120000, window: 200000 }));
    await invalidateChanges(browser.queryClient, conversationNotice(2));
    await expect.element(contextRing()).toBeVisible();
    expect(layout()).toEqual(before);

    const ring = box(contextRing().element());
    const middle = ({ top, bottom }: typeof ring) => (top + bottom) / 2;
    expect(middle(ring)).toBeCloseTo(middle(before.send), 0);
    if (width > 640) {
      expect(middle(ring)).toBeGreaterThan(before.hint.top);
      expect(middle(ring)).toBeLessThan(before.hint.bottom);
    }
    if (width < 640 && place !== "Instance") {
      // The controls take several lines, and Effort is on the last one.
      const effort = box(panel().getByRole("combobox", { name: "Effort" }).element());
      expect(effort.top).toBeGreaterThan(before.runsOn.bottom);
      expect(before.send.bottom).toBeCloseTo(effort.bottom, 0);
    }
    expect(ring.height).toBe(20);
    expect(before.send.left - ring.right).toBeGreaterThanOrEqual(0);
    expect(before.send.left - ring.right).toBeLessThanOrEqual(8);
  },
);

/** Whether each eighth of the ring has the accent color, clockwise from the top. */
const filledEighths = async () => {
  const ring = contextRing().element();
  // On its way to the new share, the fill passes through other shares.
  await Promise.all(ring.getAnimations({ subtree: true }).map(({ finished }) => finished));
  const { left, top, width } = ring.getBoundingClientRect();
  // The disabled button of the empty box has the accent color without a hover style.
  const accent = getComputedStyle(panel().getByRole("button", { name: "Send" }).element());
  return Array.from({ length: 8 }, (_, eighth) => {
    const angle = ((eighth + 0.5) / 8) * 2 * Math.PI;
    const line = width / 2 - 1.25;
    const painted = document.elementFromPoint(
      left + width / 2 + line * Math.sin(angle),
      top + width / 2 - line * Math.cos(angle),
    );
    return painted !== null && getComputedStyle(painted).stroke === accent.backgroundColor;
  });
};

it("fills the context window ring clockwise with the used share, up to the whole ring", async () => {
  serveContext();
  await visit();
  for (const [index, { used, now, eighths }] of [
    { used: 50000, now: 50000, eighths: 2 },
    { used: 150000, now: 150000, eighths: 6 },
    { used: 240000, now: 200000, eighths: 8 },
    { used: 0, now: 0, eighths: 0 },
  ].entries()) {
    serveContext(ContextUsage.make({ used, window: 200000 }));
    await invalidateChanges(browser.queryClient, conversationNotice(index + 2));
    await expect.element(contextRing()).toHaveAttribute("aria-valuenow", String(now));
    await expect.element(contextRing()).toHaveAttribute("aria-valuemax", "200000");
    expect(await filledEighths()).toEqual(
      Array.from({ length: 8 }, (_, eighth) => eighth < eighths),
    );
  }
});
