// @module-tag timing
import { PermissionGrant } from "@usine/core/access";
import { afterEach, beforeEach, expect, it } from "vitest";
import { page } from "vitest/browser";
import {
  conversationBrowser,
  type ConversationBrowser,
} from "~/components/conversations/browser-fixture";
import { seedViews } from "~/features/projects/views-fixture";
import {
  ada,
  conversationId,
  conversationOf,
  conversationProject,
  queued,
  waiting,
} from "~/lib/conversations/fixture";
import { taskOverview } from "~/lib/tasks/fixture";
import { sessionOf } from "~/lib/testing/access";
import "~/index.css";

let browser: ConversationBrowser;

const operator = (["read", "operate"] as const).map((permission) =>
  PermissionGrant.make({ permission, scope: conversationProject }),
);
const messages = () => page.getByLabelText("Messages");

beforeEach(async () => {
  await page.viewport(1280, 900);
  browser = conversationBrowser();
});

afterEach(() => browser.close());

it("names the computer that a turn waits for, and cancels the turn from its row", async () => {
  browser.server.conversations.set(
    conversationId,
    conversationOf([
      { turn: "t-1", member: ada, text: "First question", minute: 1, state: waiting("Laptop", 1) },
      { turn: "t-2", member: ada, text: "Second question", minute: 2, state: queued },
    ]),
  );
  const overview = taskOverview();
  seedViews(browser.queryClient, overview);
  await browser.visit({
    path: `/tokens?conversation=${conversationId}`,
    session: sessionOf(operator, ada),
    overview,
  });
  await expect.element(messages().getByText("Waiting for Laptop to connect.")).toBeVisible();
  await expect.element(messages().getByText("Queued after the turn before it")).toBeVisible();
  await messages().getByRole("button", { name: "Cancel", exact: true }).click();
  await messages().getByRole("button", { name: "Confirm cancel" }).click();
  await expect
    .poll(() => browser.server.requests)
    .toContain(`POST /api/conversations/${conversationId}/turns/t-1/cancel`);
});
