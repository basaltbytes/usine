// @module-tag timing
import { PermissionGrant } from "@usine/core/access";
import { afterEach, beforeEach, expect, it } from "vitest";
import { page } from "vitest/browser";
import {
  conversationBrowser,
  type ConversationBrowser,
} from "~/components/conversations/browser-fixture";
import { computersQuery } from "~/lib/conversations/queries";
import { ada, computerView, conversationProject } from "~/lib/conversations/fixture";
import { configurationQuery } from "~/lib/configuration/queries";
import { configurationFixture } from "~/lib/configuration/fixture";
import { seedViews } from "~/features/projects/views-fixture";
import { taskOverview } from "~/lib/tasks/fixture";
import { sessionOf } from "~/lib/testing/access";
import "~/index.css";

let browser: ConversationBrowser;

beforeEach(async () => {
  await page.viewport(1280, 900);
  browser = conversationBrowser();
});

afterEach(() => browser.close());

const visit = async () => {
  const overview = taskOverview();
  seedViews(browser.queryClient, overview);
  browser.queryClient.setQueryData(configurationQuery().queryKey, configurationFixture());
  await browser.visit({
    path: "/configuration/supervisor",
    session: sessionOf(
      [PermissionGrant.make({ permission: "read", scope: conversationProject })],
      ada,
    ),
    overview,
  });
};

it("lists the member's computers, and renames and removes one", async () => {
  browser.server.computers = [computerView];
  await visit();
  const list = page.getByRole("list", { name: "Computers" });
  await expect.element(list.getByText("Connected · Claude Code · Claude Max")).toBeVisible();

  await list.getByRole("button", { name: "Rename" }).click();
  await list.getByRole("textbox", { name: "Computer name" }).fill("  Studio ");
  await list.getByRole("button", { name: "Save name" }).click();
  await expect.element(list.getByText("Studio")).toBeVisible();

  await list.getByRole("button", { name: "Remove" }).click();
  await list.getByRole("button", { name: "Confirm remove" }).click();
  await expect.poll(() => list.elements()).toHaveLength(0);
  await expect
    .element(
      page.getByText("Turn on a computer in the Usine desktop app, under Settings → Supervisor."),
    )
    .toBeVisible();
  expect(browser.queryClient.getQueryData(computersQuery().queryKey)?.computers).toEqual([]);
});
