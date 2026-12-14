// @module-tag timing
import { seedViews } from "~/features/projects/views-fixture";
import { overviewViewAnswer } from "~/lib/testing/views";
import { adminGrants, sessionOf } from "~/lib/testing/access";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { type PermissionGrant, PermissionGrant as Grant } from "@usine/core/access";
import { RequestRan, StandingGrantId } from "@usine/core/permission-request";
import { ProjectId } from "@usine/core/project";
import type { WebPages } from "@usine/core/configuration";
import { ReadyOverview } from "@usine/api/overview";
import { Schema } from "effect";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { page } from "vitest/browser";
import { configurationFixture } from "~/lib/configuration/fixture";
import { configurationQuery } from "~/lib/configuration/queries";
import {
  ada,
  answered,
  conversationId,
  conversationOf,
  conversationProject,
  conversationServer,
  type ConversationServer,
  encodedResponse,
  stepEvents,
  supervisorCalls,
} from "~/lib/conversations/fixture";
import {
  loopChangeRequest,
  messageRequest,
  type PermissionServer,
  permissionServer,
  ranOnce,
  retryGrant,
  retryRequest,
} from "~/lib/conversations/request-fixture";
import { sessionQuery } from "~/lib/permissions";
import { taskOverview } from "~/lib/tasks/fixture";
import { routeTree } from "~/route-tree.gen";
import "~/index.css";

let host: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;
let conversations: ConversationServer;
let permissions: PermissionServer;
let answer: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

// The operator client keeps the `fetch` it first sees, so this one forwards to each test's server.
globalThis.fetch = (input, init) => answer(input, init);

const viewer: ReadonlyArray<PermissionGrant> = [
  Grant.make({ permission: "read", scope: conversationProject }),
];

const mount = async (path: string, grants: ReadonlyArray<PermissionGrant>) => {
  queryClient.setQueryData(sessionQuery().queryKey, sessionOf(grants, ada));
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [path] }),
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
};

/** A turn that made the requests `requests` with its second call, between two reads. */
const requesting = (requests: ReturnType<typeof retryRequest>[]) => {
  conversations.conversations.set(conversationId, {
    ...conversationOf([
      {
        turn: "t-1",
        member: ada,
        text: "Retry run 7431",
        minute: 1,
        state: answered(1),
        answer: "The retry waits for your answer.",
      },
    ]),
    requests,
  });
  conversations.events.set(
    conversationId,
    stepEvents("t-1", 1, [
      ...supervisorCalls(1),
      { tool: "mcp__usine__retry", input: { runId: "run-7431" } },
      { tool: "mcp__usine__intervene", input: { runId: "run-7431" } },
      ...supervisorCalls(1),
    ]),
  );
};

const request = (name: string) => page.getByRole("group", { name: `Permission request: ${name}` });

/** The `settings.web_pages` of the overview that the fake server returns. */
let webPages: WebPages;

beforeEach(async () => {
  document.documentElement.classList.add("dark");
  await page.viewport(1280, 900);
  webPages = "all";
  const fake = conversationServer(async (url) => {
    const read = overviewViewAnswer(
      ReadyOverview.make({ ...taskOverview(), webPages }),
      url.pathname,
    );
    return read === undefined
      ? encodedResponse(Schema.Array(Schema.Never), [])
      : Response.json(read);
  });
  const supervisor = permissionServer(fake.server, fake.fetch);
  conversations = fake.server;
  permissions = supervisor.server;
  answer = supervisor.fetch;
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  seedViews(queryClient, taskOverview());
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  document.documentElement.classList.remove("dark");
  flushSync(() => root.unmount());
  queryClient.clear();
  host.remove();
});

it("shows the full issue before approval and links the published issue in the outcome", async () => {
  const repository = "acme/api";
  const url = "https://github.com/acme/api/issues/42";
  const body = "First line\n" + "More detail. ".repeat(30) + "Final line";
  const fields = {
    operation: "createIssue",
    summary: "Create a GitHub issue",
    arguments: {
      project: "usine",
      body: { repository, title: "Backups", body, toLane: "authored:Ready" },
    },
    target: repository,
    grantable: false,
  };
  requesting([
    retryRequest(fields),
    retryRequest({
      ...fields,
      id: "r-2",
      toolCall: "call-3",
      answerable: false,
      state: RequestRan.make({
        ...ranOnce(4),
        result: JSON.stringify({ repository, number: 42, url }),
      }),
    }),
  ]);
  await mount(`/conversations?conversation=${conversationId}`, adminGrants);
  const draft = request(fields.summary).first();
  await expect.element(draft.getByText("Backups")).toBeVisible();
  await expect.element(draft.getByText("authored:Ready")).toBeVisible();
  await expect.element(draft.getByText(/Final line/)).toBeVisible();
  await expect.element(draft.getByRole("button", { name: "Allow once" })).toBeVisible();
  await expect
    .element(page.getByRole("link", { name: "acme/api#42" }))
    .toHaveAttribute("href", url);
});

it("shows that approving an issue without a destination applies no labels", async () => {
  const summary = "Create a GitHub issue";
  requesting([
    retryRequest({
      operation: "createIssue",
      summary,
      arguments: {
        project: "usine",
        body: { repository: "acme/api", title: "Backups", body: "Keep reads available." },
      },
      target: "acme/api",
      grantable: false,
    }),
  ]);
  await mount(`/conversations?conversation=${conversationId}`, adminGrants);
  await expect.element(request(summary).getByText("toLane")).toBeVisible();
  await expect.element(request(summary).getByText("No lane (no labels)")).toBeVisible();
});

it("answers a request once at its call and shows who allowed it and what it did", async () => {
  requesting([retryRequest(), loopChangeRequest({ answerable: false })]);
  await mount(`/conversations?conversation=${conversationId}`, adminGrants);
  const retry = request("Retry a failed run");
  await expect.element(retry).toBeVisible();
  await expect.element(retry.getByRole("button", { name: "Allow once" })).toBeVisible();
  await expect.element(retry.getByRole("button", { name: /^Allow always for / })).toBeVisible();
  await expect.element(retry.getByRole("button", { name: "Deny" })).toBeVisible();
  const loopChange = request("Replace a configuration entity");
  await expect.element(loopChange.getByText(/Answering needs maintain access on /u)).toBeVisible();
  expect(loopChange.getByRole("button", { name: /^Allow|^Deny/u }).elements()).toHaveLength(0);
  await retry.getByRole("button", { name: "Allow once" }).click();
  await expect.element(retry.getByText("Allowed once by ada · Ran")).toBeVisible();
  expect(retry.getByRole("button", { name: "Allow once" }).elements()).toHaveLength(0);
  expect(permissions.answers).toEqual(["r-1 once"]);
});

it("offers no Allow always for with the essential pages, which hide Standing grants", async () => {
  webPages = "essential";
  seedViews(queryClient, ReadyOverview.make({ ...taskOverview(), webPages }));
  requesting([retryRequest()]);
  await mount(`/conversations?conversation=${conversationId}`, adminGrants);
  const retry = request("Retry a failed run");
  await expect.element(retry.getByRole("button", { name: "Allow once" })).toBeVisible();
  expect(
    retry
      .getByRole("button", { name: /^Allow|^Deny/u })
      .elements()
      .map((button) => button.textContent),
  ).toEqual(["Allow once", "Deny"]);
});

it("offers only once and deny for an operator message, and no answer to a reader", async () => {
  requesting([messageRequest()]);
  await mount(`/conversations?conversation=${conversationId}`, adminGrants);
  const message = request("Send an operator message");
  await expect.element(message.getByRole("button", { name: "Allow once" })).toBeVisible();
  expect(
    message
      .getByRole("button", { name: /^Allow|^Deny/u })
      .elements()
      .map((button) => button.textContent),
  ).toEqual(["Allow once", "Deny"]);
  flushSync(() => root.unmount());
  root = createRoot(host);
  queryClient.clear();
  seedViews(queryClient, taskOverview());
  requesting([retryRequest({ answerable: false })]);
  await mount(`/conversations?conversation=${conversationId}`, viewer);
  const retry = request("Retry a failed run");
  await expect.element(retry.getByText(/^Waiting for an answer/)).toBeVisible();
  expect(retry.getByRole("button").elements()).toHaveLength(0);
});

it("lists a project's standing grants with revocation on its Access page", async () => {
  const project = ProjectId.make("usine");
  permissions.grants.push(
    retryGrant({ project }),
    retryGrant({ id: StandingGrantId.make("g-2"), project, revocable: false }),
    retryGrant({ id: StandingGrantId.make("g-3"), summary: "Retry in another project" }),
  );
  queryClient.setQueryData(configurationQuery().queryKey, configurationFixture());
  await mount("/projects/usine/access", adminGrants);
  const grants = page.getByRole("region", { name: "Standing grants" }).getByRole("table");
  await expect.element(grants.getByText("Retry a failed run").first()).toBeVisible();
  expect(grants.getByText("Retry in another project").elements()).toHaveLength(0);
  expect(grants.getByRole("columnheader", { name: "Project" }).elements()).toHaveLength(0);
  expect(grants.getByRole("button", { name: "Revoke" }).elements()).toHaveLength(1);
  await grants.getByRole("button", { name: "Revoke" }).click();
  await grants.getByRole("button", { name: "Confirm revocation" }).click();
  await expect.poll(() => permissions.grants.map(({ id }) => id)).toEqual(["g-2", "g-3"]);
});

it("lists the calls that ran on the instance's Access page", async () => {
  permissions.actions.push(retryRequest({ state: ranOnce(4), answerable: false }));
  queryClient.setQueryData(configurationQuery().queryKey, configurationFixture());
  await mount("/configuration/access", adminGrants);
  await expect
    .element(
      page
        .getByRole("region", { name: "Allowed calls" })
        .getByRole("table")
        .getByText("Allowed once by ada"),
    )
    .toBeVisible();
});
