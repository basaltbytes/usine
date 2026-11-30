import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { InstanceScope, PermissionGrant } from "@usine/core/access";
import { ReleaseVersion } from "@usine/core/upgrade";
import { FactoryOverview, ReadyOverview } from "@usine/orchestrator/operator";
import { UpgradeView } from "@usine/orchestrator/operator/http";
import { Schema } from "effect";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { upgradeQuery } from "~/features/configuration/queries";
import { configurationFixture } from "~/lib/configuration/fixture";
import { configurationQuery } from "~/lib/configuration/queries";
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

const overviewWith = (webPages: "all" | "essential") =>
  ReadyOverview.make({ projects: [], loops: [], needsYou: [], webPages });

it("shows Page not shown at a hidden URL and the page once the setting changes", async () => {
  await page.viewport(1440, 900);
  let webPages: "all" | "essential" = "essential";
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input: RequestInfo | URL) => {
    const url = new URL(
      input instanceof Request ? input.url : String(input),
      globalThis.location.href,
    );
    return url.pathname === "/api/overview"
      ? Response.json(Schema.encodeSync(FactoryOverview)(overviewWith(webPages)))
      : Response.json({ message: "Not in this test" }, { status: 404 });
  };
  vi.stubGlobal("EventSource", ChangeStream);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(sessionQuery().queryKey, {
    permissions: [PermissionGrant.make({ permission: "read", scope: InstanceScope.make() })],
  });
  client.setQueryData(overviewQuery().queryKey, overviewWith(webPages));
  client.setQueryData(attentionQuery().queryKey, overviewWith(webPages));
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

    webPages = "all";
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
