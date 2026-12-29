// @module-tag timing
import { afterEach, beforeEach, expect, it } from "vitest";
import { page } from "vitest/browser";
import {
  conversationBrowser,
  type ConversationBrowser,
  visitAsOperator,
} from "~/components/conversations/browser-fixture";
import {
  answeredConversation,
  conversationId,
  secondConversation,
} from "~/lib/conversations/fixture";
import "~/index.css";

let browser: ConversationBrowser;

beforeEach(async () => {
  await page.viewport(320, 840);
  browser = conversationBrowser();
});

afterEach(() => browser.close());

it("shows the unread count clear of the filter button and starts a conversation on a 320px touch screen", async () => {
  expect(matchMedia("(pointer: coarse)").matches).toBe(true);
  browser.server.conversations.set(conversationId, answeredConversation());
  browser.server.conversations.set("c-2", secondConversation());
  const router = await visitAsOperator(browser, "/tokens?conversation=inbox");
  const list = page.getByRole("region", { name: "Conversations" });
  const count = list.getByText("2 unread");
  await expect.element(count).toBeVisible();
  const filter = list.getByRole("button", { name: "Filter conversations" });
  await expect.element(filter).toBeVisible();
  const countOverlapsFilter = () => {
    const a = count.element().getBoundingClientRect();
    const b = filter.element().getBoundingClientRect();
    return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
  };
  await expect.poll(countOverlapsFilter).toBe(false);
  const start = list.getByRole("button", { name: "New conversation" });
  await expect.element(start).toBeVisible();
  const hit = () => {
    const { x, y, width, height } = start.element().getBoundingClientRect();
    return document.elementFromPoint(x + width / 2, y + height / 2)?.closest("button");
  };
  await expect.poll(hit).toBe(start.element());
  await start.click();
  await expect.poll(() => router.state.location.search).toHaveProperty("conversation", "new");
});
