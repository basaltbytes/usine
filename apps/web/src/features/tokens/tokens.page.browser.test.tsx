// @module-tag timing
import { adminAccess, adminGrants } from "~/lib/testing/access";
import { TokenView } from "@usine/api/auth";
import { PermissionGrant } from "@usine/core/access";
import { Schema } from "effect";
import { AccessContext } from "~/lib/permissions";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ReadyNavigationView } from "@usine/api/overview";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { page } from "vitest/browser";
import { PageCommandsProvider } from "~/components/command-palette/context";
import { CommandPalette } from "~/components/command-palette/palette";
import { WithRouter } from "~/lib/testing/memory-router";
import { TokensPage } from "./tokens.page";
import { pluginOperationsQuery, tokensQuery } from "./queries";
import { recheckOperation } from "./fixture";
import "~/index.css";

const decodeTokens = Schema.decodeUnknownSync(Schema.Array(TokenView));
const encodedAdministrator = Schema.encodeSync(Schema.Array(PermissionGrant))(adminGrants);

it("distinguishes tokens with the same name and confirms revocation through the page control", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity, retry: false } },
  });
  let tokens = decodeTokens(
    ["first", "second"].map((id) => ({
      id,
      name: "Laptop",
      createdAt: 0,
      lastUsedAt: 0,
      kind: id === "first" ? "session" : "device",
      scopes: encodedAdministrator,
      pluginOperations: [],
      expiresAt: null,
    })),
  );
  client.setQueryData(tokensQuery().queryKey, tokens);
  client.setQueryData(pluginOperationsQuery().queryKey, []);
  const requests: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    if (init?.method === "GET") return Response.json(tokens);
    requests.push(`${init?.method} ${new URL(String(input)).pathname}`);
    tokens = tokens.filter(({ id }) => id !== "second");
    return Response.json({ ok: true });
  };
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    flushSync(() =>
      root.render(
        <AccessContext.Provider value={adminAccess}>
          <QueryClientProvider client={client}>
            <WithRouter>
              <PageCommandsProvider>
                <CommandPalette
                  overview={ReadyNavigationView.make({
                    identities: [],
                    projects: [],
                    loops: [],
                    webPages: "all",
                  })}
                />
                <TokensPage />
              </PageCommandsProvider>
            </WithRouter>
          </QueryClientProvider>
        </AccessContext.Provider>,
      ),
    );
    await expect
      .element(page.getByText("Browser session · Access follows your role bindings"))
      .toBeVisible();
    expect(page.getByRole("button", { name: "Edit scopes", exact: true }).elements()).toHaveLength(
      1,
    );
    await page.getByRole("button", { name: "Open commands" }).click();
    await page.getByRole("combobox").fill("Revoke");
    await expect
      .element(page.getByRole("option", { name: "Revoke · Laptop · first", exact: true }))
      .toBeVisible();
    await page.getByRole("option", { name: "Revoke · Laptop · second", exact: true }).click();
    await expect.element(page.getByRole("button", { name: "Confirm revocation" })).toBeVisible();
    expect(requests).toEqual([]);
    await page.getByRole("button", { name: "Keep token" }).click();
    await page.getByRole("button", { name: "Open commands" }).click();
    await page.getByRole("combobox").fill("Revoke second");
    await page.getByRole("option", { name: "Revoke · Laptop · second", exact: true }).click();
    await page.getByRole("button", { name: "Confirm revocation" }).click();
    await expect.poll(() => requests).toEqual(["DELETE /api/tokens/second"]);
    await page.getByRole("button", { name: "Open commands" }).click();
    await page.getByRole("combobox").fill("Revoke");
    await expect
      .element(page.getByRole("option", { name: "Revoke · Laptop · second", exact: true }))
      .not.toBeInTheDocument();
    await expect
      .element(page.getByRole("option", { name: "Revoke · Laptop · first", exact: true }))
      .toBeVisible();
  } finally {
    flushSync(() => root.unmount());
    client.clear();
    host.remove();
    globalThis.fetch = originalFetch;
  }
});

it("shows a device token's operation ceiling, its unknown operations, its plugin operations, and expiry", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity, retry: false } },
  });
  const expiresAt = Date.UTC(2027, 0, 2, 3, 4);
  client.setQueryData(pluginOperationsQuery().queryKey, [recheckOperation]);
  client.setQueryData(
    tokensQuery().queryKey,
    decodeTokens([
      {
        id: "agent",
        name: "Laptop agent",
        createdAt: 0,
        lastUsedAt: 0,
        kind: "device",
        scopes: encodedAdministrator,
        operations: ["operator.overview", "operator.approve", "operator.renamed"],
        unknownOperations: ["operator.renamed"],
        pluginOperations: ["tool.recheck", "tool.removed"],
        expiresAt,
      },
    ]),
  );
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    flushSync(() =>
      root.render(
        <AccessContext.Provider value={adminAccess}>
          <QueryClientProvider client={client}>
            <WithRouter>
              <PageCommandsProvider>
                <TokensPage />
              </PageCommandsProvider>
            </WithRouter>
          </QueryClientProvider>
        </AccessContext.Provider>,
      ),
    );
    await expect
      .element(page.getByText("Operations: operator.overview, operator.approve, operator.renamed"))
      .toBeVisible();
    await expect
      .element(page.getByText("Unknown operations: operator.renamed.", { exact: false }))
      .toBeVisible();
    await expect
      .element(
        page.getByText(
          "Plugin operations: Check again (tool.recheck), tool.removed (no loaded plugin declares it)",
        ),
      )
      .toBeVisible();
    await expect
      .element(page.getByText(`Expires ${new Date(expiresAt).toLocaleString()}`, { exact: false }))
      .toBeVisible();
  } finally {
    flushSync(() => root.unmount());
    client.clear();
    host.remove();
  }
});
