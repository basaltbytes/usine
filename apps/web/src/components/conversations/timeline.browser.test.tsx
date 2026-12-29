// @module-tag timing
import { afterEach, beforeEach, expect, it } from "vitest";
import { page } from "vitest/browser";
import {
  conversationBrowser,
  type ConversationBrowser,
  visitAsOperator,
} from "~/components/conversations/browser-fixture";
import { ada, conversationId, conversationOf, queued, waiting } from "~/lib/conversations/fixture";
import "~/index.css";

let browser: ConversationBrowser;

const messages = () => page.getByLabelText("Messages");

beforeEach(async () => {
  await page.viewport(1280, 900);
  browser = conversationBrowser();
});

afterEach(() => browser.close());

it("names what a turn waits for, and cancels the turn from its row with one press", async () => {
  browser.server.conversations.set(
    conversationId,
    conversationOf([
      { turn: "t-1", member: ada, text: "First question", minute: 1, state: waiting("Laptop", 1) },
      { turn: "t-2", member: ada, text: "Second question", minute: 2, state: queued },
    ]),
  );
  await visitAsOperator(browser, `/tokens?conversation=${conversationId}`);
  await expect.element(messages().getByText("Waiting for Laptop to connect.")).toBeVisible();
  await expect.element(messages().getByText("Queued after the turn before it")).toBeVisible();
  await messages().getByRole("button", { name: "Cancel", exact: true }).click();
  await expect
    .poll(() => browser.server.requests)
    .toContain(`POST /api/conversations/${conversationId}/turns/t-1/cancel`);
  await expect.element(messages().getByText("Canceled by ada")).toBeVisible();
});

it("says that a turn waits for a computer that runs another conversation", async () => {
  browser.server.conversations.set(
    conversationId,
    conversationOf([
      {
        turn: "t-1",
        member: ada,
        text: "First question",
        minute: 1,
        state: waiting("Laptop", 1, true),
      },
    ]),
  );
  await visitAsOperator(browser, `/conversations?conversation=${conversationId}`);
  const line = "Waiting for Laptop to finish another conversation.";
  await expect.element(messages().getByText(line)).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: /Why is run 7431 waiting\?/u }).getByText(line))
    .toBeVisible();
});
