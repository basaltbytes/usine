// @module-tag timing
import { adminGrants, sessionOf } from "~/lib/testing/access";
import { type PermissionGrant, PermissionGrant as Grant } from "@usine/core/access";
import { RequestRan, StandingGrantId } from "@usine/core/permission-request";
import { ProjectId } from "@usine/core/project";
import type { WebPages } from "@usine/core/configuration";
import { ReadyOverview } from "@usine/api/overview";
import { afterEach, beforeEach, expect, it } from "vitest";
import { page } from "vitest/browser";
import {
  conversationBrowser,
  type ConversationBrowser,
} from "~/components/conversations/browser-fixture";
import { seedViews } from "~/features/projects/views-fixture";
import { configurationFixture } from "~/lib/configuration/fixture";
import { configurationQuery } from "~/lib/configuration/queries";
import {
  ada,
  answered,
  conversationId,
  conversationOf,
  conversationProject,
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
import { taskOverview } from "~/lib/tasks/fixture";
import "~/index.css";

let browser: ConversationBrowser;
let permissions: PermissionServer;
/** The `settings.web_pages` of the overview that the fake server returns. */
let webPages: WebPages;

const viewer: ReadonlyArray<PermissionGrant> = [
  Grant.make({ permission: "read", scope: conversationProject }),
];

const mount = (path: string, grants: ReadonlyArray<PermissionGrant>) => {
  const overview = ReadyOverview.make({ ...taskOverview(), webPages });
  seedViews(browser.queryClient, overview);
  return browser.visit({ path, session: sessionOf(grants, ada), overview });
};

/** A turn that made the requests `requests` with its second call, between two reads. */
const requesting = (requests: ReturnType<typeof retryRequest>[]) => {
  browser.server.conversations.set(conversationId, {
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
  browser.server.events.set(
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

beforeEach(async () => {
  document.documentElement.classList.add("dark");
  await page.viewport(1280, 900);
  webPages = "all";
  browser = conversationBrowser();
  browser.intercept((next) => {
    const supervisor = permissionServer(browser.server, next);
    permissions = supervisor.server;
    return supervisor.fetch;
  });
});

afterEach(() => {
  document.documentElement.classList.remove("dark");
  browser.close();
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
  browser.leave();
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
  browser.queryClient.setQueryData(configurationQuery().queryKey, configurationFixture());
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
  browser.queryClient.setQueryData(configurationQuery().queryKey, configurationFixture());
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
