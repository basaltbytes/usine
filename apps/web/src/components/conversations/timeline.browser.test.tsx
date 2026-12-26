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

const visit = async (path: string) => {
  const overview = taskOverview();
  seedViews(browser.queryClient, overview);
  await browser.visit({ path, session: sessionOf(operator, ada), overview });
};

it("names what a turn waits for, and cancels the turn from its row with one press", async () => {
  browser.server.conversations.set(
    conversationId,
    conversationOf([
      { turn: "t-1", member: ada, text: "First question", minute: 1, state: waiting("Laptop", 1) },
      { turn: "t-2", member: ada, text: "Second question", minute: 2, state: queued },
    ]),
  );
  await visit(`/tokens?conversation=${conversationId}`);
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
  await visit(`/conversations?conversation=${conversationId}`);
  const line = "Waiting for Laptop to finish another conversation.";
  await expect.element(messages().getByText(line)).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: /Why is run 7431 waiting\?/u }).getByText(line))
    .toBeVisible();
});
