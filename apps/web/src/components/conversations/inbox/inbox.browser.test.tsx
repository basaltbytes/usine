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
import {
  ada,
  answered,
  conversationOf,
  conversationProject,
  errorResponse,
  queued,
  running,
} from "~/lib/conversations/fixture";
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

afterEach(() => {
  vi.restoreAllMocks();
  browser.close();
});

it("lists only the conversations that match the filters while another one is open", async () => {
  add("unread", conversationProject, "unread");
  add("open", conversationProject, "read");
  add("other-unread", otherProject, "unread");
  add("archived", otherProject, "read");
  browser.server.archives.add("archived");
  const router = await mount("open");
  await expect.poll(inboxRows).toEqual(["unread", "open", "other-unread"]);
  await list().getByRole("button", { name: "Filter conversations" }).click();
  const archived = page.getByRole("menuitemcheckbox", { name: "Archived" });
  await archived.click();
  await expect.poll(inboxRows).toEqual(["archived"]);
  await archived.click();
  await page.getByRole("menuitemcheckbox", { name: "Unread" }).click();
  await expect.poll(inboxRows).toEqual(["unread", "other-unread"]);
  await page.getByRole("menuitemradio", { name: "basaltbytes/usine" }).click();
  await expect.poll(inboxRows).toEqual(["unread"]);
  expect(router.state.location.search).toHaveProperty("conversation", "open");
  await expect.element(page.getByLabelText("Messages").getByText("Because.")).toBeVisible();
  await page.getByRole("menuitem", { name: "Clear filters" }).click();
  await expect.poll(inboxRows).toEqual(["unread", "open", "other-unread"]);
});

// Catches a row that says only that the last message waits while the supervisor answers another.
it("says that a conversation runs while its last message waits behind the running one", async () => {
  const posts = [
    { turn: "t-1", member: ada, text: "Why?", minute: 1, state: running(1) },
    { turn: "t-2", member: ada, text: "And?", minute: 2, state: queued },
  ];
  const record = conversationOf(posts, { id: "busy", title: "Busy", scope: conversationProject });
  browser.server.conversations.set("busy", record);
  await mount("inbox");
  await expect.element(list().getByText("Running", { exact: true })).toBeVisible();
});

it("keeps a conversation that is read under Unread listed until the filter changes", async () => {
  add("first", conversationProject, "unread");
  add("second", conversationProject, "unread");
  add("read", conversationProject, "read");
  await mount("inbox");
  const filters = list().getByRole("button", { name: "Filter conversations" });
  const unread = page.getByRole("menuitemcheckbox", { name: "Unread" });
  await filters.click();
  await unread.click();
  await expect.poll(inboxRows).toEqual(["first", "second"]);
  await userEvent.keyboard("{Escape}");
  await list()
    .getByRole("button", { name: /Question first.*ada/u })
    .click();
  await expect.element(list().getByText("1 unread")).toBeVisible();
  await expect.poll(() => browser.server.reads.get("first")).toBe(2);
  await expect.poll(() => browser.queryClient.isFetching()).toBe(0);
  expect(inboxRows()).toEqual(["first", "second"]);
  await filters.click();
  await unread.click();
  await expect.poll(inboxRows).toEqual(["first", "second", "read"]);
  await unread.click();
  await expect.poll(inboxRows).toEqual(["second"]);
});

it("moves focus from an archived row to the next one, and to the list's header after the last", async () => {
  add("first", conversationProject, "read");
  add("second", conversationProject, "read");
  await mount("inbox");
  const row = (id: string) =>
    list().getByRole("button", { name: new RegExp(`Question ${id}.*ada`, "u") });
  await list().getByRole("button", { name: "Actions for Question first" }).click();
  await page.getByRole("menuitem", { name: "Archive" }).click();
  await expect.element(row("second")).toHaveFocus();
  await userEvent.click(row("second"), { button: "right" });
  await page.getByRole("menuitem", { name: "Archive" }).click();
  await expect.poll(inboxRows).toEqual([]);
  await expect.element(list().getByRole("button", { name: "Filter conversations" })).toHaveFocus();
});

it("archives a row before the server answers and puts it back when the request fails", async () => {
  add("first", conversationProject, "unread");
  add("second", conversationProject, "unread");
  await mount("inbox");
  await expect.poll(inboxRows).toEqual(["first", "second"]);
  let refuse = (_refusal: Response) => {};
  const answer = new Promise<Response>((resolve) => {
    refuse = resolve;
  });
  // The later reads never answer, so only the rollback can put the row back.
  browser.intercept((next) => (input, init) => {
    const { pathname } = new URL(input instanceof Request ? input.url : input, location.href);
    if (pathname === "/api/conversations/first/archive") return answer;
    return pathname === "/api/conversations" || pathname === "/api/conversations/unread"
      ? new Promise(() => {})
      : next(input, init);
  });
  await list().getByRole("button", { name: "Actions for Question first" }).click();
  await page.getByRole("menuitem", { name: "Archive" }).click();
  await expect.poll(inboxRows).toEqual(["second"]);
  await expect.element(list().getByText("1 unread")).toBeVisible();
  const header = (unread: number) =>
    page.getByRole("button", { name: `Ask the supervisor, ${unread} unread` });
  await expect.element(header(1)).toBeInTheDocument();
  refuse(errorResponse("conversation.not_found", { conversation: "first" }, "Not archived.", 404));
  await expect.poll(inboxRows).toEqual(["first", "second"]);
  await expect.element(header(2)).toBeInTheDocument();
  await expect.element(list().getByText("Not archived.")).toBeVisible();
});

/** Holds each archive request of `first` until the returned function is called, and logs both. */
const holdArchive = () => {
  const log: Array<string> = [];
  let release = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  browser.intercept((next) => async (input, init) => {
    const { pathname } = new URL(input instanceof Request ? input.url : input, location.href);
    if (pathname !== "/api/conversations/first/archive") return next(input, init);
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    log.push(`${method} sent`);
    await released;
    const answer = await next(input, init);
    log.push(`${method} answered`);
    return answer;
  });
  return { log, release: () => release() };
};

it("keeps an archived row away when the list is read before and after the server answers", async () => {
  add("first", conversationProject, "unread");
  add("second", conversationProject, "unread");
  await mount("inbox");
  const { log, release } = holdArchive();
  await list().getByRole("button", { name: "Actions for Question first" }).click();
  await page.getByRole("menuitem", { name: "Archive" }).click();
  await expect.poll(inboxRows).toEqual(["second"]);
  await expect.poll(() => log).toEqual(["POST sent"]);

  const { requests } = browser.server;
  requests.length = 0;
  window.dispatchEvent(new Event("focus"));
  await expect.poll(() => requests).toContain("GET /api/conversations");
  await expect.poll(() => browser.queryClient.isFetching()).toBe(0);
  expect(inboxRows()).toEqual(["second"]);
  const header = page.getByRole("button", { name: "Ask the supervisor, 1 unread" });
  await expect.element(header).toBeInTheDocument();

  // The reads after the answer hang, so the row stays away only if the answer itself is kept.
  browser.intercept((next) => (input, init) => {
    const { pathname } = new URL(input instanceof Request ? input.url : input, location.href);
    return pathname === "/api/conversations" || pathname === "/api/conversations/unread"
      ? new Promise(() => {})
      : next(input, init);
  });
  release();
  await expect.poll(() => browser.queryClient.isMutating()).toBe(0);
  await expect.poll(() => browser.queryClient.isFetching()).toBe(2);
  expect(inboxRows()).toEqual(["second"]);
  await expect.element(header).toBeInTheDocument();
});

it("sends an unarchive only after the archive before it is answered, and shows both at once", async () => {
  add("first", conversationProject, "read");
  add("second", conversationProject, "read");
  await mount("inbox");
  const { log, release } = holdArchive();
  const actions = list().getByRole("button", { name: "Actions for Question first" });
  const filters = list().getByRole("button", { name: "Filter conversations" });
  const archived = page.getByRole("menuitemcheckbox", { name: "Archived" });
  await actions.click();
  await page.getByRole("menuitem", { name: "Archive" }).click();
  await filters.click();
  await archived.click();
  await expect.poll(inboxRows).toEqual(["first"]);
  await userEvent.keyboard("{Escape}");
  await actions.click();
  await page.getByRole("menuitem", { name: "Unarchive" }).click();
  await expect.poll(inboxRows).toEqual([]);
  await filters.click();
  await archived.click();
  await expect.poll(inboxRows).toEqual(["first", "second"]);
  release();
  await expect
    .poll(() => log)
    .toEqual(["POST sent", "POST answered", "DELETE sent", "DELETE answered"]);
  await expect
    .poll(() => browser.queryClient.isMutating() + browser.queryClient.isFetching())
    .toBe(0);
  expect(inboxRows()).toEqual(["first", "second"]);
});

const entries = () =>
  page
    .getByRole("menuitem")
    .elements()
    .map((entry) => entry.textContent);

it("offers the same entries on a secondary press and on the three-dot button", async () => {
  add("first", conversationProject, "read");
  await mount("inbox");
  const expected = ["OpenO", "Copy linkC", "ArchiveA"];
  await userEvent.click(list().getByRole("button", { name: /Question first.*ada/u }), {
    button: "right",
  });
  await expect.poll(entries).toEqual(expected);
  await userEvent.keyboard("{Escape}");
  await expect.poll(entries).toEqual([]);
  await list().getByRole("button", { name: "Actions for Question first" }).click();
  await expect.poll(entries).toEqual(expected);
});

it("offers no archive for a credential without a member", async () => {
  add("unread", conversationProject, "unread");
  browser.server.memberless = true;
  await mount("inbox", adminSession);
  await list().getByRole("button", { name: "Actions for Question unread" }).click();
  await expect.poll(entries).toEqual(["OpenO", "Copy linkC"]);
  expect(list().getByRole("button", { name: "Archive" }).elements()).toHaveLength(0);
});

it("selects a menu's entry by its letter, and copies a link that opens the conversation", async () => {
  add("first", conversationProject, "read");
  add("second", conversationProject, "read");
  const router = await mount("inbox");
  const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  const actions = list().getByRole("button", { name: "Actions for Question second" });
  await actions.click();
  await expect.element(page.getByRole("menu")).toHaveFocus();
  await userEvent.keyboard("c");
  await expect.element(page.getByText("Link copied")).toBeVisible();
  expect(copy.mock.calls).toEqual([[`${location.origin}/?conversation=second`]]);
  await expect.poll(entries).toEqual([]);
  await actions.click();
  await expect.element(page.getByRole("menu")).toHaveFocus();
  await userEvent.keyboard("o");
  await expect.poll(() => router.state.location.search).toHaveProperty("conversation", "second");
});

it("archives a row in one press without opening it, and moves focus to the next row", async () => {
  add("first", conversationProject, "read");
  add("second", conversationProject, "read");
  const router = await mount("inbox");
  await list()
    .getByRole("button", { name: /Question first.*ada/u })
    .hover();
  await list().getByRole("button", { name: "Archive" }).first().click();
  await expect.poll(inboxRows).toEqual(["second"]);
  await expect.element(list().getByRole("button", { name: /Question second.*ada/u })).toHaveFocus();
  expect(router.state.location.search).toHaveProperty("conversation", "inbox");
});

it("keeps the arrow keys and Escape of a row's menu from the list and the open conversation", async () => {
  add("first", conversationProject, "read");
  add("second", conversationProject, "read");
  const router = await mount("first");
  const actions = list().getByRole("button", { name: "Actions for Question first" });
  await expect.element(actions).toBeInTheDocument();
  await userEvent.click(actions);
  const entry = page.getByRole("menuitem", { name: "Open" });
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
