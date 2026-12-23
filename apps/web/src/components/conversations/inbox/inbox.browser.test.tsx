// @module-tag timing
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { ProjectView, ReadyOverview } from "@usine/api/overview";
import { ProjectScope } from "@usine/core/access";
import { Conversation, ConversationId, ConversationTitle } from "@usine/core/conversation";
import { ProjectId } from "@usine/core/project";
import { RepositoryName } from "@usine/core/repository";
import { Schema } from "effect";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { seedViews } from "~/features/projects/views-fixture";
import {
  ada,
  answered,
  conversationOf,
  conversationProject,
  conversationServer,
  type ConversationServer,
  encodedResponse,
} from "~/lib/conversations/fixture";
import { sessionQuery } from "~/lib/permissions";
import { taskOverview } from "~/lib/tasks/fixture";
import { adminGrants, sessionOf } from "~/lib/testing/access";
import { overviewViewAnswer } from "~/lib/testing/views";
import { routeTree } from "~/route-tree.gen";
import "~/index.css";

let host: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;
let server: ConversationServer;
let answer: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

// The operator client keeps the `fetch` it first sees, so this one forwards to each test's server.
globalThis.fetch = (input, init) => answer(input, init);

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

/** Adds an answered conversation, which `ada` has read when `read` is set. */
const add = (id: string, scope: ProjectScope, read: boolean) => {
  const view = conversationOf([
    { turn: "t-1", member: ada, text: "Why?", minute: 1, state: answered(1), answer: "Because." },
  ]);
  server.conversations.set(id, {
    ...view,
    conversation: Conversation.make({
      ...view.conversation,
      id: ConversationId.make(id),
      title: ConversationTitle.make(`Question ${id}`),
      scope,
    }),
  });
  if (read) server.reads.set(id, 2);
};

/** Opens the inbox's full page on `target`, a conversation or `inbox`. */
const mount = async (target: string) => {
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [`/conversations?conversation=${target}`] }),
    context: { queryClient },
    defaultPendingMs: 0,
    defaultPendingMinMs: 0,
  });
  const loaded = router.load();
  flushSync(() =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    ),
  );
  await loaded;
  return router;
};

const list = () => page.getByRole("region", { name: "Conversations" });
const rows = () =>
  [...document.querySelectorAll<HTMLElement>("[data-inbox-row]")].map(
    ({ dataset }) => dataset.inboxRow,
  );

beforeEach(async () => {
  await page.viewport(1280, 900);
  const overview = twoProjects();
  const fake = conversationServer(async (url) => {
    const read = overviewViewAnswer(overview, url.pathname);
    return read === undefined
      ? encodedResponse(Schema.Array(Schema.Never), [])
      : Response.json(read);
  });
  server = fake.server;
  answer = fake.fetch;
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  seedViews(queryClient, overview);
  queryClient.setQueryData(sessionQuery().queryKey, sessionOf(adminGrants, ada));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  flushSync(() => root.unmount());
  queryClient.clear();
  host.remove();
});

it("lists the unread conversations of the chosen project, and the open one", async () => {
  add("unread", conversationProject, false);
  add("read", conversationProject, true);
  add("other-unread", otherProject, false);
  add("other-open", otherProject, true);
  await mount("other-open");
  await expect.poll(rows).toEqual(["unread", "read", "other-unread", "other-open"]);
  await list().getByRole("button", { name: "Filter conversations" }).click();
  await page.getByRole("menuitemcheckbox", { name: "Unread" }).click();
  await expect.poll(rows).toEqual(["unread", "other-unread", "other-open"]);
  await page.getByRole("menuitemradio", { name: "basaltbytes/usine" }).click();
  await expect.poll(rows).toEqual(["unread", "other-open"]);
});

it("offers no archive for a credential without a member", async () => {
  add("unread", conversationProject, false);
  server.memberless = true;
  await mount("inbox");
  const row = list().getByRole("button", { name: /Question unread/u });
  await userEvent.click(row, { button: "right" });
  await expect.poll(rows).toEqual(["unread"]);
  expect(page.getByRole("menuitem").elements()).toHaveLength(0);
  expect(
    list()
      .getByRole("button", { name: /^Actions for/u })
      .elements(),
  ).toHaveLength(0);
});

it("keeps the arrow keys and Escape of a row's menu from the list and the open conversation", async () => {
  add("first", conversationProject, true);
  add("second", conversationProject, true);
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
