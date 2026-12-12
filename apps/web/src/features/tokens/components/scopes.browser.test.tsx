// @module-tag timing
import { accessOf } from "~/lib/testing/access";
import { PermissionGrant, ProjectScope, TokenId } from "@usine/core/access";
import { ProjectId } from "@usine/core/project";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { page } from "vitest/browser";
import { AccessContext } from "~/lib/permissions";
import { configurationQuery } from "~/lib/configuration/queries";
import { configurationFixture } from "~/lib/configuration/fixture";
import { pluginOperationsQuery } from "~/features/tokens/queries";
import { recheckOperation } from "~/features/tokens/fixture";
import { TokenScopes } from "./scopes";
import "~/index.css";

it("offers only granted scopes and displays the new secret once", async () => {
  const grants = [
    PermissionGrant.make({
      permission: "read",
      scope: ProjectScope.make({ project: ProjectId.make("alpha") }),
    }),
  ];
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity, retry: false } },
  });
  client.setQueryData(configurationQuery().queryKey, configurationFixture());
  client.setQueryData(pluginOperationsQuery().queryKey, [recheckOperation]);
  const requests: unknown[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (_input, options) => {
    requests.push(await new Response(options?.body).json());
    return Response.json({ token: "one-time-secret" });
  };
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    flushSync(() =>
      root.render(
        <QueryClientProvider client={client}>
          <AccessContext.Provider value={accessOf(grants)}>
            <TokenScopes />
          </AccessContext.Provider>
        </QueryClientProvider>,
      ),
    );
    await expect.element(page.getByLabelText("Instance admin")).not.toBeInTheDocument();
    await page.getByLabelText("Token name").fill("Read alpha");
    await page.getByRole("checkbox", { name: "Read · alpha" }).click();
    await page.getByRole("button", { name: "Create token" }).click();
    await expect
      .element(page.getByLabelText("Copy this token now. You cannot read it again."))
      .toHaveValue("one-time-secret");
    expect(requests).toEqual([
      {
        name: "Read alpha",
        scopes: [{ permission: "read", scope: { _tag: "Project", project: "alpha" } }],
      },
    ]);
  } finally {
    flushSync(() => root.unmount());
    client.clear();
    host.remove();
    globalThis.fetch = original;
  }
});

it("sends an operation ceiling and an expiry with a new token, and keeps or removes a ceiling on edit", async () => {
  const grants = [
    PermissionGrant.make({
      permission: "read",
      scope: ProjectScope.make({ project: ProjectId.make("alpha") }),
    }),
  ];
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity, retry: false } },
  });
  client.setQueryData(configurationQuery().queryKey, configurationFixture());
  client.setQueryData(pluginOperationsQuery().queryKey, [recheckOperation]);
  const requests: unknown[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (_input, options) => {
    requests.push(await new Response(options?.body).json());
    return Response.json(options?.method === "POST" ? { token: "one-time-secret" } : { ok: true });
  };
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const token = { id: TokenId.make("agent"), scopes: grants, operations: ["operator.overview"] };
  try {
    flushSync(() =>
      root.render(
        <QueryClientProvider client={client}>
          <AccessContext.Provider value={accessOf(grants)}>
            <TokenScopes />
            <TokenScopes token={token} />
          </AccessContext.Provider>
        </QueryClientProvider>,
      ),
    );
    await page.getByLabelText("Token name").fill("Agent");
    await page.getByLabelText("Operations").first().fill("operator.overview, operator.detail");
    await page.getByLabelText("Expires").fill("2027-01-02T03:04");
    await page.getByRole("button", { name: "Create token" }).click();
    await expect.poll(() => requests).toHaveLength(1);
    await page.getByRole("button", { name: "Save scopes" }).click();
    await expect.poll(() => requests).toHaveLength(2);
    await expect.element(page.getByLabelText("Operations").last()).toHaveValue("operator.overview");
    await page.getByLabelText("Operations").last().fill("");
    await page.getByRole("button", { name: "Save scopes" }).click();
    await expect.poll(() => requests).toHaveLength(3);
    const scopes = [{ permission: "read", scope: { _tag: "Project", project: "alpha" } }];
    expect(requests).toEqual([
      {
        name: "Agent",
        scopes: [],
        operations: ["operator.overview", "operator.detail"],
        expiresAt: new Date("2027-01-02T03:04").getTime(),
      },
      { scopes },
      { scopes, operations: null },
    ]);
  } finally {
    flushSync(() => root.unmount());
    client.clear();
    host.remove();
    globalThis.fetch = original;
  }
});

it("sends the loaded plugins' operations that a member picks, and keeps an unloaded one on edit", async () => {
  const grants = [
    PermissionGrant.make({
      permission: "operate",
      scope: ProjectScope.make({ project: ProjectId.make("alpha") }),
    }),
  ];
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity, retry: false } },
  });
  client.setQueryData(configurationQuery().queryKey, configurationFixture());
  client.setQueryData(pluginOperationsQuery().queryKey, [recheckOperation]);
  const requests: unknown[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (_input, options) => {
    requests.push(await new Response(options?.body).json());
    return Response.json(options?.method === "POST" ? { token: "one-time-secret" } : { ok: true });
  };
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const token = { id: TokenId.make("agent"), scopes: [], pluginOperations: ["tool.removed"] };
  try {
    flushSync(() =>
      root.render(
        <QueryClientProvider client={client}>
          <AccessContext.Provider value={accessOf(grants)}>
            <TokenScopes />
            <TokenScopes token={token} />
          </AccessContext.Provider>
        </QueryClientProvider>,
      ),
    );
    const recheck = page.getByRole("checkbox", { name: "Check again · tool.recheck" });
    await page.getByLabelText("Token name").fill("Agent");
    await recheck.first().click();
    await page.getByRole("button", { name: "Create token" }).click();
    await expect.poll(() => requests).toHaveLength(1);
    // The name that no loaded plugin declares stays listed, and checked.
    await expect
      .element(page.getByRole("checkbox", { name: "tool.removed · no loaded plugin declares it" }))
      .toBeChecked();
    await page.getByRole("button", { name: "Save scopes" }).click();
    await expect.poll(() => requests).toHaveLength(2);
    await recheck.last().click();
    await page.getByRole("button", { name: "Save scopes" }).click();
    await expect.poll(() => requests).toHaveLength(3);
    expect(requests).toEqual([
      { name: "Agent", scopes: [], pluginOperations: ["tool.recheck"] },
      { scopes: [] },
      { scopes: [], pluginOperations: ["tool.removed", "tool.recheck"] },
    ]);
  } finally {
    flushSync(() => root.unmount());
    client.clear();
    host.remove();
    globalThis.fetch = original;
  }
});
