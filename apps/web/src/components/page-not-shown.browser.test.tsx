import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { administratorPermissions, InstanceScope, PermissionGrant } from "@usine/core/access";
import type { WebPages } from "@usine/config/factory";
import { ReleaseVersion } from "@usine/core/upgrade";
import { FactoryOverview, ReadyOverview } from "@usine/orchestrator/operator";
import { UpgradeView } from "@usine/orchestrator/operator/http";
import { Schema } from "effect";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { upgradeQuery } from "~/features/configuration/queries";
import { configurationFixture } from "~/lib/configuration/fixture";
import { configurationQuery } from "~/lib/configuration/queries";
import { deskFixture } from "~/lib/desk/fixture";
import { deskQuery } from "~/lib/desk/queries";
import { attentionQuery, overviewQuery } from "~/lib/overview";
import { sessionQuery } from "~/lib/permissions";
import { routeTree } from "~/route-tree.gen";
import "~/index.css";

/** The change stream, which the test drives instead of the server. */
class ChangeStream extends EventTarget {
  static current: ChangeStream | undefined;
  onopen: ((event: Event) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  close = () => {};
  constructor() {
    super();
    ChangeStream.current = this;
  }
}

const overviewWith = (webPages: WebPages) =>
  ReadyOverview.make({ projects: [], loops: [], needsYou: [], webPages });

/**
 * The server that each test drives. The API client keeps the first `fetch` it sees, so every test
 * installs the same `serverFetch` and changes this state instead.
 */
type Server = { webPages: WebPages; requests: Array<string> };

const server: Server = { webPages: "essential", requests: [] };

const serverFetch = async (input: RequestInfo | URL) => {
  const url = new URL(
    input instanceof Request ? input.url : String(input),
    globalThis.location.href,
  );
  server.requests.push(url.pathname);
  return url.pathname === "/api/overview"
    ? Response.json(Schema.encodeSync(FactoryOverview)(overviewWith(server.webPages)))
    : Response.json({ message: "Not in this test" }, { status: 404 });
};

describe("each page that the essential pages hide", () => {
  const { empty } = deskFixture(Date.parse("2026-10-20T10:00:00.000Z"));

  /** Mounts the app for an instance admin at `path` with `webPages`, and records each request path. */
  const mount = async (path: string, webPages: WebPages = "essential") => {
    await page.viewport(1440, 900);
    server.webPages = webPages;
    server.requests = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = serverFetch;
    vi.stubGlobal("EventSource", ChangeStream);
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    client.setQueryData(sessionQuery().queryKey, { permissions: administratorPermissions });
    client.setQueryData(overviewQuery().queryKey, overviewWith(webPages));
    client.setQueryData(attentionQuery().queryKey, overviewWith(webPages));
    client.setQueryData(deskQuery().queryKey, empty);
    const router = createRouter({
      routeTree,
      context: { queryClient: client },
      history: createMemoryHistory({ initialEntries: [path] }),
    });
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    await router.load();
    flushSync(() =>
      root.render(
        <QueryClientProvider client={client}>
          <RouterProvider router={router} />
        </QueryClientProvider>,
      ),
    );
    const unmount = () => {
      flushSync(() => root.unmount());
      client.clear();
      host.remove();
      globalThis.fetch = originalFetch;
      vi.unstubAllGlobals();
    };
    return { router, unmount };
  };

  const inboxButton = () => page.getByRole("button", { name: /^Ask the supervisor/u });

  it.each(["/members", "/tokens", "/conversations"])(
    "shows Page not shown at %s and keeps the URL",
    async (path) => {
      const { router, unmount } = await mount(path);
      try {
        await expect
          .element(page.getByText("Page not shown", { exact: true }).first())
          .toBeVisible();
        expect(router.state.location.pathname).toBe(path);
        expect(inboxButton().elements()).toHaveLength(0);
      } finally {
        unmount();
      }
    },
  );

  it("opens the supervisor inbox for ?conversation=inbox with all pages", async () => {
    // The panel is lazy, so the test loads it first; an opened panel then shows within the wait.
    await import("~/components/conversations/panel");
    const { unmount } = await mount("/?conversation=inbox", "all");
    try {
      await expect.element(page.getByRole("dialog")).toBeVisible();
    } finally {
      unmount();
    }
  });

  it("opens no supervisor inbox and requests no conversations for ?conversation=inbox", async () => {
    // The panel is lazy, so the test loads it first; an opened panel then shows within the wait.
    await import("~/components/conversations/panel");
    const { router, unmount } = await mount("/?conversation=inbox");
    try {
      // An open modal panel hides the page from the accessibility tree, so the wait includes it.
      await expect
        .element(page.getByRole("heading", { name: "Overview", includeHidden: true }))
        .toBeInTheDocument();
      // Gives the inbox panel time to open and request its conversations.
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(page.getByRole("dialog").elements()).toHaveLength(0);
      expect(router.state.location.search).toEqual({ conversation: "inbox" });
      expect(page.getByText("Page not shown", { exact: true }).elements()).toHaveLength(0);
      expect(inboxButton().elements()).toHaveLength(0);
      expect(server.requests.filter((request) => request.startsWith("/api/conversations"))).toEqual(
        [],
      );
    } finally {
      unmount();
    }
  });
});

it("shows Page not shown at a hidden URL and the page once the setting changes", async () => {
  await page.viewport(1440, 900);
  server.webPages = "essential";
  const originalFetch = globalThis.fetch;
  globalThis.fetch = serverFetch;
  vi.stubGlobal("EventSource", ChangeStream);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(sessionQuery().queryKey, {
    permissions: [PermissionGrant.make({ permission: "read", scope: InstanceScope.make() })],
  });
  client.setQueryData(overviewQuery().queryKey, overviewWith(server.webPages));
  client.setQueryData(attentionQuery().queryKey, overviewWith(server.webPages));
  client.setQueryData(configurationQuery().queryKey, configurationFixture());
  client.setQueryData(
    upgradeQuery().queryKey,
    UpgradeView.make({
      running: "1.0.1",
      channel: "latest",
      mode: "propose",
      supported: true,
      available: ReleaseVersion.make("1.0.2"),
      phase: "idle",
      message: null,
      outcome: null,
    }),
  );
  const router = createRouter({
    routeTree,
    context: { queryClient: client },
    history: createMemoryHistory({ initialEntries: ["/configuration/settings"] }),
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
    await expect.element(page.getByText("Page not shown", { exact: true }).first()).toBeVisible();
    await expect
      .element(page.getByText("usine config edit settings instance", { exact: true }))
      .toBeVisible();
    expect(router.state.location.pathname).toBe("/configuration/settings");
    expect(page.getByRole("link", { name: "Loops" }).elements()).toHaveLength(0);
    expect(page.getByRole("link", { name: "Tokens" }).elements()).toHaveLength(0);

    server.webPages = "all";
    ChangeStream.current?.dispatchEvent(
      new MessageEvent("change", {
        data: JSON.stringify({
          revision: 1,
          reset: false,
          changes: [{ kind: "configuration", id: "instance" }],
        }),
      }),
    );
    await expect.element(page.getByText("settings.web_pages", { exact: true })).toBeVisible();
    await expect.element(page.getByRole("link", { name: "Tokens" })).toBeVisible();
    await expect.element(page.getByRole("link", { name: "Loops" })).toBeVisible();
    expect(page.getByText("Page not shown", { exact: true }).elements()).toHaveLength(0);
    expect(router.state.location.pathname).toBe("/configuration/settings");
  } finally {
    flushSync(() => root.unmount());
    client.clear();
    host.remove();
    globalThis.fetch = originalFetch;
    vi.unstubAllGlobals();
  }
});
