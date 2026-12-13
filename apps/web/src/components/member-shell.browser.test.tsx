// @module-tag timing
import { seedViews } from "~/features/projects/views-fixture";
import { adminGrants, adminSession, sessionOf } from "~/lib/testing/access";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { PermissionGrant, ProjectScope } from "@usine/core/access";
import { ProjectId } from "@usine/core/project";
import { ReadyOverview } from "@usine/api/overview";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { sessionQuery } from "~/lib/permissions";
import { routeTree } from "~/route-tree.gen";

/** Matches a request for the overview's navigation, attention entries, or whole overview. */
const overviewRead = /\/api\/views\/(navigation|attention|overview)$/u;
import { memoryRouter } from "~/lib/testing/memory-router";
import { MemberShell } from "./member-shell";
import "~/index.css";

/** The test's refused sign-out, whose sentence the page shows. */
const signOutFailure = {
  code: "usine.store_failed",
  data: { store: "member", operation: "sign out" },
  message: "Sign-out test response",
};

it("opens access granted while the No project access page stays focused", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(sessionQuery().queryKey, sessionOf([]));
  let granted = false;
  let reads = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    if (new URL(String(input), location.href).pathname !== "/api/auth/session")
      return originalFetch(input, init);
    reads += 1;
    return Response.json({ ...sessionOf(granted ? adminGrants : []), csrf: "" });
  };
  const router = memoryRouter(() => (
    <MemberShell>
      <p>Granted access</p>
    </MemberShell>
  ));
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  try {
    await router.load();
    flushSync(() =>
      root.render(
        <QueryClientProvider client={client}>
          <RouterProvider router={router} />
        </QueryClientProvider>,
      ),
    );
    await expect.element(page.getByText("No project access", { exact: true })).toBeVisible();
    await vi.advanceTimersByTimeAsync(59_999);
    expect(reads).toBe(0);
    granted = true;
    await vi.advanceTimersByTimeAsync(1);
    await expect.element(page.getByText("Granted access", { exact: true })).toBeVisible();
    expect(reads).toBe(1);
    await vi.advanceTimersByTimeAsync(180_000);
    expect(reads).toBe(1);
  } finally {
    flushSync(() => root.unmount());
    client.clear();
    host.remove();
    globalThis.fetch = originalFetch;
    vi.useRealTimers();
  }
});

it("shows why a personal identity refuses the member, with sign-out and no tokens", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity, retry: false } },
  });
  const refusal = "This instance acts on GitHub as octocat, so only octocat can sign in.";
  const requests: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const path = new URL(String(input), location.href).pathname;
    requests.push(`${init?.method ?? "GET"} ${path}`);
    if (path === "/api/auth/session")
      return Response.json({
        ...sessionOf([]),
        member: { id: 2, login: "bob", addedAt: 0, addedBy: "octocat" },
        csrf: "",
        refusal,
      });
    if (path === "/api/auth/sign-out") return Response.json(signOutFailure, { status: 500 });
    return Response.json(
      {
        code: "access.denied",
        data: {
          reason: "personal_identity",
          permission: "read",
          operation: `${init?.method ?? "GET"} ${path}`,
          scope: "any",
          project: "",
        },
        message: refusal,
      },
      { status: 403 },
    );
  };
  const router = createRouter({
    routeTree,
    context: { queryClient: client },
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await router.load();
    flushSync(() =>
      root.render(
        <QueryClientProvider client={client}>
          <RouterProvider router={router} />
        </QueryClientProvider>,
      ),
    );
    await expect.element(page.getByText("Sign-in not allowed", { exact: true })).toBeVisible();
    await expect.element(page.getByText(refusal, { exact: true })).toBeVisible();
    await expect
      .element(page.getByRole("link", { name: "Tokens", exact: true }))
      .not.toBeInTheDocument();
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect.element(page.getByText("Sign-out test response", { exact: true })).toBeVisible();
    expect(requests).toContain("POST /api/auth/sign-out");
    expect(requests.filter((request) => overviewRead.test(request))).toEqual([]);
  } finally {
    flushSync(() => root.unmount());
    client.clear();
    host.remove();
    globalThis.fetch = originalFetch;
  }
});

for (const [permission, initial] of [
  ["none", "/"],
  ["none", "/tokens"],
  ["none", "revoked"],
  ["maintain", "/"],
] as const) {
  const permissions =
    permission === "none"
      ? []
      : [
          PermissionGrant.make({
            permission,
            scope: ProjectScope.make({ project: ProjectId.make("test") }),
          }),
        ];
  it(`keeps own tokens and sign-out usable without read permission (${permission}, ${initial})`, async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { staleTime: Infinity, retry: false } },
    });
    if (initial === "revoked") {
      client.setQueryData(sessionQuery().queryKey, adminSession);
      seedViews(
        client,
        ReadyOverview.make({ projects: [], loops: [], needsYou: [], webPages: "all" }),
      );
    }
    const requests: string[] = [];
    let tokens = [
      {
        id: "device",
        name: "Laptop",
        createdAt: 0,
        lastUsedAt: 0,
        kind: "device",
        scopes: [],
        pluginOperations: [],
        expiresAt: null,
      },
    ];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const path = new URL(String(input), location.href).pathname;
      requests.push(`${init?.method ?? "GET"} ${path}`);
      if (path === "/api/auth/session")
        return Response.json({ ...sessionOf(permissions), csrf: "" });
      if (path === "/api/tokens") return Response.json(tokens);
      if (path === "/api/tokens/device" && init?.method === "DELETE") {
        tokens = [];
        return Response.json({ ok: true });
      }
      if (path === "/api/auth/sign-out") return Response.json(signOutFailure, { status: 500 });
      return Response.json(
        {
          code: "access.denied",
          data: {
            reason: "permission",
            permission: "read",
            operation: `${init?.method ?? "GET"} ${path}`,
            scope: "any",
            project: "",
          },
          message: "Access denied",
        },
        { status: 403 },
      );
    };
    const router = createRouter({
      routeTree,
      context: { queryClient: client },
      history: createMemoryHistory({
        initialEntries: [initial === "revoked" ? "/tokens" : initial],
      }),
    });
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await router.load();
      flushSync(() =>
        root.render(
          <QueryClientProvider client={client}>
            <RouterProvider router={router} />
          </QueryClientProvider>,
        ),
      );
      if (initial === "revoked") {
        await expect.element(page.getByText("Laptop", { exact: true })).toBeVisible();
        await client.invalidateQueries(sessionQuery());
      }
      await expect.element(page.getByRole("navigation", { name: "Account" })).toBeVisible();
      await expect.element(page.getByRole("button", { name: "Sign out" })).toBeVisible();
      if (initial === "/") {
        await expect.element(page.getByText("No project access", { exact: true })).toBeVisible();
        await page.getByRole("link", { name: "Tokens", exact: true }).click();
      }
      await expect.element(page.getByText("Laptop", { exact: true })).toBeVisible();
      await page.getByRole("button", { name: "Revoke", exact: true }).click();
      await page.getByRole("button", { name: "Confirm revocation" }).click();
      await expect.element(page.getByText("Laptop", { exact: true })).not.toBeInTheDocument();
      await page.getByRole("button", { name: "Sign out" }).click();
      await expect.element(page.getByText("Sign-out test response", { exact: true })).toBeVisible();
      expect(requests).toContain("DELETE /api/tokens/device");
      expect(requests).toContain("POST /api/auth/sign-out");
      expect(requests.filter((request) => overviewRead.test(request))).toEqual([]);
    } finally {
      flushSync(() => root.unmount());
      client.clear();
      host.remove();
      globalThis.fetch = originalFetch;
    }
  });
}
