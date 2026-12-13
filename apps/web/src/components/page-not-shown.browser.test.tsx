// @module-tag timing
import { seedViews } from "~/features/projects/views-fixture";
import { overviewViewAnswer } from "~/lib/testing/views";
import { adminSession, sessionOf } from "~/lib/testing/access";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { InstanceScope, PermissionGrant } from "@usine/core/access";
import type { WebPages } from "@usine/core/configuration";
import { ReleaseVersion } from "@usine/core/upgrade";
import { ReadyOverview } from "@usine/api/overview";
import { type ConversationStatusView } from "@usine/api/conversation";
import { UpgradeView } from "@usine/api/upgrade";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { upgradeQuery } from "~/features/configuration/queries";
import { configurationFixture } from "~/lib/configuration/fixture";
import { configurationQuery } from "~/lib/configuration/queries";
import { deskFixture } from "~/lib/desk/fixture";
import { deskQuery } from "~/lib/desk/queries";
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

type SupervisorStatus = typeof ConversationStatusView.Type;

const ready: SupervisorStatus = {
  state: "ready",
  reason: null,
  placement: "container",
  tools: "read",
  refusal: null,
};
const notReady: SupervisorStatus = {
  state: "setup-required",
  reason: "Supervisor sessions run in a container, and Podman or Docker isn't installed",
  placement: "container",
  tools: "read",
  refusal: null,
};

/**
 * The server that each test drives. The API client keeps the first `fetch` it sees, so every test
 * installs the same `serverFetch` and changes this state instead. A `failing` status read answers
 * with a 500.
 */
type Server = {
  webPages: WebPages;
  status: SupervisorStatus | "failing";
  requests: Array<string>;
};

const server: Server = { webPages: "essential", status: notReady, requests: [] };

const serverFetch = async (input: RequestInfo | URL) => {
  const url = new URL(
    input instanceof Request ? input.url : String(input),
    globalThis.location.href,
  );
  server.requests.push(url.pathname);
  switch (url.pathname) {
    case "/api/changes":
      return new Response(
        new ReadableStream({
          start(controller) {
            new ChangeStream().addEventListener("change", (e) => {
              if (e instanceof MessageEvent)
                controller.enqueue(new TextEncoder().encode(`event: change\ndata: ${e.data}\n\n`));
            });
          },
        }),
      );
    case "/api/views/navigation":
    case "/api/views/attention":
      return Response.json(overviewViewAnswer(overviewWith(server.webPages), url.pathname));
    case "/api/conversations/status":
      return server.status === "failing"
        ? Response.json({ message: "The status read failed" }, { status: 500 })
        : Response.json(server.status);
    case "/api/conversations/unread":
      return Response.json({ count: 0 });
    case "/api/conversations":
      return Response.json({ conversations: [] });
    default:
      return Response.json({ message: "Not in this test" }, { status: 404 });
  }
};

/** Sends a `configuration` change notice, as the server does when the supervisor's status changes. */
const configurationNotice = (revision: number) =>
  ChangeStream.current?.dispatchEvent(
    new MessageEvent("change", {
      data: JSON.stringify({
        revision,
        reset: false,
        changes: [{ kind: "configuration", id: "instance" }],
      }),
    }),
  );

describe("each page that the essential pages hide", () => {
  const { empty } = deskFixture(Date.parse("2026-10-20T10:00:00.000Z"));

  /** Mounts the app for an instance admin at `path` with `webPages`, and records each request path. */
  const mount = async (path: string, webPages: WebPages = "essential") => {
    await page.viewport(1440, 900);
    server.webPages = webPages;
    server.requests = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = serverFetch;

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    client.setQueryData(sessionQuery().queryKey, adminSession);
    seedViews(client, overviewWith(webPages));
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

  // The breadcrumb of /conversations is a link named Conversations too, so this is the sidebar's.
  const conversationsLink = () => document.querySelectorAll('a[href="/conversations"]');
  const inboxRequests = () =>
    server.requests.filter(
      (path) => path === "/api/conversations" || path === "/api/conversations/unread",
    );
  // An open modal panel hides the page from the accessibility tree, so the wait includes it.
  const overviewHeading = () =>
    page.getByRole("heading", { name: "Overview", includeHidden: true });
  // Gives a panel time to open and request its conversations.
  const settle = () => new Promise((resolve) => setTimeout(resolve, 500));

  it.each(["/members", "/tokens"])("shows Page not shown at %s and keeps the URL", async (path) => {
    server.status = ready;
    const { router, unmount } = await mount(path);
    try {
      await expect.element(page.getByText("Page not shown", { exact: true }).first()).toBeVisible();
      await expect.element(page.getByText("usine config edit settings instance")).toBeVisible();
      expect(router.state.location.pathname).toBe(path);
    } finally {
      unmount();
    }
  });

  describe("while the supervisor isn't ready", () => {
    it("shows Supervisor not ready at /conversations with the status reason and /setup", async () => {
      server.status = notReady;
      const { router, unmount } = await mount("/conversations");
      try {
        await expect.element(page.getByText("Supervisor not ready")).toBeVisible();
        await expect.element(page.getByText(notReady.reason ?? "")).toBeVisible();
        await expect
          .element(page.getByText("An instance admin sets it up at /setup."))
          .toBeVisible();
        expect(page.getByText("usine config edit settings instance").elements()).toHaveLength(0);
        expect(router.state.location.pathname).toBe("/conversations");
        expect(inboxButton().elements()).toHaveLength(0);
        expect(conversationsLink()).toHaveLength(0);
        expect(inboxRequests()).toEqual([]);
      } finally {
        unmount();
      }
    });

    it.each(["/", "/?conversation=inbox"])(
      "shows no inbox at %s and requests no conversations",
      async (path) => {
        server.status = notReady;
        // The panel is lazy, so the test loads it first; an opened panel then shows within the wait.
        await import("~/components/conversations/panel");
        const { router, unmount } = await mount(path);
        try {
          await expect.element(overviewHeading()).toBeInTheDocument();
          await settle();
          expect(page.getByRole("dialog").elements()).toHaveLength(0);
          expect(router.state.location.pathname).toBe("/");
          expect(page.getByText("Page not shown", { exact: true }).elements()).toHaveLength(0);
          expect(inboxButton().elements()).toHaveLength(0);
          expect(conversationsLink()).toHaveLength(0);
          expect(server.requests).toContain("/api/conversations/status");
          expect(inboxRequests()).toEqual([]);
        } finally {
          unmount();
        }
      },
    );
  });

  describe("once the supervisor is ready", () => {
    it("shows the inbox button and Conversations, and the inbox at /conversations", async () => {
      server.status = ready;
      const { unmount } = await mount("/conversations");
      try {
        await expect.element(page.getByText("No conversations", { exact: true })).toBeVisible();
        await expect.element(inboxButton()).toBeVisible();
        expect(conversationsLink()).toHaveLength(1);
        expect(page.getByText("Page not shown", { exact: true }).elements()).toHaveLength(0);
      } finally {
        unmount();
      }
    });

    it("opens the supervisor inbox for ?conversation=inbox", async () => {
      server.status = ready;
      await import("~/components/conversations/panel");
      const { unmount } = await mount("/?conversation=inbox");
      try {
        await expect.element(page.getByRole("dialog")).toBeVisible();
      } finally {
        unmount();
      }
    });
  });

  it("opens the inbox at ?conversation=inbox when a notice follows the change to ready, and closes it after the change back", async () => {
    server.status = notReady;
    await import("~/components/conversations/panel");
    const { router, unmount } = await mount("/?conversation=inbox");
    try {
      await expect.element(overviewHeading()).toBeInTheDocument();
      await settle();
      expect(page.getByRole("dialog").elements()).toHaveLength(0);

      server.status = ready;
      configurationNotice(1);
      await expect.element(page.getByRole("dialog")).toBeVisible();

      server.status = notReady;
      configurationNotice(2);
      await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
      await expect.element(inboxButton()).not.toBeInTheDocument();
      expect(router.state.location.search).toEqual({ conversation: "inbox" });
    } finally {
      unmount();
    }
  });

  describe("when the status read fails", () => {
    const statusRequests = () =>
      server.requests.filter((path) => path === "/api/conversations/status").length;

    it("shows Supervisor not ready at /conversations without a reason, and reads the status a bounded number of times", async () => {
      server.status = "failing";
      const { router, unmount } = await mount("/conversations");
      try {
        await expect.element(page.getByText("Supervisor not ready")).toBeVisible();
        await expect
          .element(page.getByText("An instance admin sets it up at /setup."))
          .toBeVisible();
        expect(
          [...document.querySelectorAll('[data-slot="empty-description"]')].map(
            ({ textContent }) => textContent,
          ),
        ).toEqual(["An instance admin sets it up at /setup."]);
        expect(router.state.location.pathname).toBe("/conversations");
        await settle();
        const reads = statusRequests();
        await settle();
        expect(statusRequests()).toBe(reads);
        expect(reads).toBeLessThanOrEqual(3);
        expect(inboxRequests()).toEqual([]);
      } finally {
        unmount();
      }
    });

    it("opens no inbox at ?conversation=inbox", async () => {
      server.status = "failing";
      await import("~/components/conversations/panel");
      const { router, unmount } = await mount("/?conversation=inbox");
      try {
        await expect.element(overviewHeading()).toBeInTheDocument();
        await settle();
        expect(page.getByRole("dialog").elements()).toHaveLength(0);
        expect(inboxButton().elements()).toHaveLength(0);
        expect(router.state.location.search).toEqual({ conversation: "inbox" });
        expect(inboxRequests()).toEqual([]);
      } finally {
        unmount();
      }
    });

    it("closes an open inbox when a refetch after ready fails, keeps the URL, and opens it again on recovery", async () => {
      server.status = ready;
      await import("~/components/conversations/panel");
      const { router, unmount } = await mount("/?conversation=inbox");
      try {
        await expect.element(page.getByRole("dialog")).toBeVisible();

        server.status = "failing";
        configurationNotice(1);
        await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
        await expect.element(inboxButton()).not.toBeInTheDocument();
        expect(router.state.location.search).toEqual({ conversation: "inbox" });

        server.status = ready;
        configurationNotice(2);
        await expect.element(page.getByRole("dialog")).toBeVisible();
      } finally {
        unmount();
      }
    });
  });

  it("opens the supervisor inbox for ?conversation=inbox with all pages, without its status at /", async () => {
    await import("~/components/conversations/panel");
    const atRoot = await mount("/", "all");
    try {
      await expect.element(overviewHeading()).toBeInTheDocument();
      await expect.element(inboxButton()).toBeVisible();
      await settle();
      expect(server.requests).not.toContain("/api/conversations/status");
      expect(inboxRequests()).toEqual(["/api/conversations/unread"]);
    } finally {
      atRoot.unmount();
    }
    const { unmount } = await mount("/?conversation=inbox", "all");
    try {
      await expect.element(page.getByRole("dialog")).toBeVisible();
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

  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(
    sessionQuery().queryKey,
    sessionOf([PermissionGrant.make({ permission: "read", scope: InstanceScope.make() })]),
  );
  seedViews(client, overviewWith(server.webPages));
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
    expect(page.getByRole("link", { name: "Settings", exact: true }).elements()).toHaveLength(0);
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
    await expect
      .element(page.getByRole("link", { name: "Settings", exact: true }).first())
      .toBeVisible();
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
