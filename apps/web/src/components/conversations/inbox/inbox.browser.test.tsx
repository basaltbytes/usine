// @module-tag timing
import { ProjectView, ReadyOverview } from "@usine/api/overview";
import { ProjectScope } from "@usine/core/access";
import { ProjectId } from "@usine/core/project";
import { RepositoryName } from "@usine/core/repository";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import {
  conversationBrowser,
  type ConversationBrowser,
  inboxRows,
} from "~/components/conversations/browser-fixture";
import { seedViews } from "~/features/projects/views-fixture";
import { ada, answered, conversationOf, conversationProject } from "~/lib/conversations/fixture";
import { taskOverview } from "~/lib/tasks/fixture";
import { adminGrants, adminSession, sessionOf } from "~/lib/testing/access";
import "~/index.css";

let browser: ConversationBrowser;

const otherProject = ProjectScope.make({ project: ProjectId.make("acme-app") });

/** The task overview with a second project, `otherProject`. */
const twoProjects = () => {
  const overview = taskOverview();
  return ReadyOverview.make({
    ...overview,
    projects: overview.projects.flatMap((project) => [
      project,
      ProjectView.make({ ...project, repository: RepositoryName.make("acme/app") }),
    ]),
  });
};

/** Adds an answered conversation, which the member has or hasn't read. */
const add = (id: string, scope: ProjectScope, state: "read" | "unread") => {
  const posts = [
    { turn: "t-1", member: ada, text: "Why?", minute: 1, state: answered(1), answer: "Because." },
  ];
  const { conversations, reads } = browser.server;
  conversations.set(id, conversationOf(posts, { id, title: `Question ${id}`, scope }));
  if (state === "read") reads.set(id, 2);
};

/** Opens the inbox's full page on `target`, a conversation or `inbox`. */
const mount = (target: string, session = sessionOf(adminGrants, ada)) => {
  const overview = twoProjects();
  seedViews(browser.queryClient, overview);
  return browser.visit({ path: `/conversations?conversation=${target}`, session, overview });
};

const list = () => page.getByRole("region", { name: "Conversations" });

beforeEach(async () => {
  await page.viewport(1280, 900);
  browser = conversationBrowser();
});

afterEach(() => browser.close());

it("lists the unread conversations of the chosen project, and the open one", async () => {
  add("unread", conversationProject, "unread");
  add("read", conversationProject, "read");
  add("other-unread", otherProject, "unread");
  add("other-open", otherProject, "read");
  await mount("other-open");
  await expect.poll(inboxRows).toEqual(["unread", "read", "other-unread", "other-open"]);
  await list().getByRole("button", { name: "Filter conversations" }).click();
  await page.getByRole("menuitemcheckbox", { name: "Unread" }).click();
  await expect.poll(inboxRows).toEqual(["unread", "other-unread", "other-open"]);
  await page.getByRole("menuitemradio", { name: "basaltbytes/usine" }).click();
  await expect.poll(inboxRows).toEqual(["unread", "other-open"]);
});

it("offers no archive for a credential without a member", async () => {
  add("unread", conversationProject, "unread");
  browser.server.memberless = true;
  await mount("inbox", adminSession);
  const row = list().getByRole("button", { name: /Question unread/u });
  await userEvent.click(row, { button: "right" });
  await expect.poll(inboxRows).toEqual(["unread"]);
  expect(page.getByRole("menuitem").elements()).toHaveLength(0);
  expect(
    list()
      .getByRole("button", { name: /^Actions for/u })
      .elements(),
  ).toHaveLength(0);
});

it("keeps the arrow keys and Escape of a row's menu from the list and the open conversation", async () => {
  add("first", conversationProject, "read");
  add("second", conversationProject, "read");
  const router = await mount("first");
  const actions = list().getByRole("button", { name: "Actions for Question first" });
  await expect.element(actions).toBeInTheDocument();
  await userEvent.click(actions);
  const entry = page.getByRole("menuitem", { name: "Archive" });
  await expect.element(entry).toBeVisible();
  const focused = vi.fn();
  list().element().addEventListener("focusin", focused);
  await userEvent.keyboard("{ArrowDown}");
  await expect.element(entry).toHaveFocus();
  expect(focused).not.toHaveBeenCalled();
  await userEvent.keyboard("{Escape}");
  await expect.element(entry).not.toBeInTheDocument();
  expect(router.state.location.search).toHaveProperty("conversation", "first");
  await userEvent.keyboard("{Escape}");
  await expect.poll(() => router.state.location.search).toHaveProperty("conversation", "inbox");
});
