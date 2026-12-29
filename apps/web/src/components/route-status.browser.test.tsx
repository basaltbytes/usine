// @module-tag timing
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  type ErrorComponentProps,
  RouterProvider,
} from "@tanstack/react-router";
import type { ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished } from "vitest";
import { page } from "vitest/browser";
import { RouteError, Unreachable } from "~/components/route-status";
import { ConfigurationUnavailable } from "~/features/configuration/configuration.page";
import { connectionQuery } from "~/lib/changes";

/** Opens a page without a connection, whose read fails until the test sets `server.up`, with `errorComponent`. */
const openPage = async (errorComponent: (props: ErrorComponentProps) => ReactNode) => {
  const server = { up: false, reads: 0 };
  const client = new QueryClient();
  client.setQueryData(connectionQuery().queryKey, "disconnected");
  const router = createRouter({
    routeTree: createRootRoute({
      loader: () => {
        server.reads += 1;
        if (!server.up) throw new Error("Bad Gateway");
      },
      component: () => <h1>Board</h1>,
      errorComponent,
    }),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  onTestFinished(() => {
    flushSync(() => root.unmount());
    host.remove();
  });
  await router.load();
  flushSync(() =>
    root.render(
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    ),
  );
  await expect.element(page.getByText("Bad Gateway")).toBeVisible();
  return { server, client };
};

// Catches a page opened during a restart of the server that waits for a click after it.
it.each([
  ["a page", RouteError],
  ["a configuration page", ConfigurationUnavailable],
])("loads %s again when the connection comes back", async (_, errorComponent) => {
  const { server, client } = await openPage(errorComponent);
  server.up = true;
  client.setQueryData(connectionQuery().queryKey, "connected");
  await expect.element(page.getByRole("heading", { name: "Board" })).toBeVisible();
});

/** Answers the change stream with 502 for `failures` requests, and then with an open stream. */
const serveChanges = (failures: number, onOpen: () => void) => {
  const original = globalThis.fetch;
  onTestFinished(() => {
    globalThis.fetch = original;
  });
  let requests = 0;
  globalThis.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href);
    if (url.pathname !== "/api/changes") return original(input, init);
    requests += 1;
    if (requests <= failures) return Promise.resolve(new Response("Bad Gateway", { status: 502 }));
    onOpen();
    return Promise.resolve(new Response(new ReadableStream()));
  };
};

it("loads the app again when a server that answered 502 is back", async () => {
  let up = () => {};
  serveChanges(1, () => up());
  const { server } = await openPage(Unreachable);
  up = () => {
    server.up = true;
  };
  await expect
    .element(page.getByRole("heading", { name: "Board" }), { timeout: 10_000 })
    .toBeVisible();
});

// Catches a page that loads without end when a read keeps failing while the server is up.
it("keeps the error of a server that is up until the member retries", async () => {
  let opened = false;
  serveChanges(0, () => {
    opened = true;
  });
  const { server } = await openPage(Unreachable);
  await expect.poll(() => opened).toBe(true);
  const { reads } = server;
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(server.reads).toBe(reads);
  server.up = true;
  await page.getByRole("button", { name: "Retry" }).click();
  await expect.element(page.getByRole("heading", { name: "Board" })).toBeVisible();
});
