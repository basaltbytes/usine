// @module-tag timing
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  type AnyRoute,
  type ErrorComponentProps,
  RouterProvider,
} from "@tanstack/react-router";
import type { ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished } from "vitest";
import { page } from "vitest/browser";
import { RouteError, RoutePending, Unreachable } from "~/components/route-status";
import { VersionGate } from "~/components/version-gate";
import { ConfigurationUnavailable } from "~/features/configuration/configuration.page";
import { connectChanges } from "~/lib/changes";
import { loadingPage } from "~/lib/strings";
import { versionHandshake, webRelease } from "~/lib/version";
import { routeTree } from "~/route-tree.gen";

/** Replaces the server for the paths that `answer` returns a response for, until the test ends. */
const serve = (answer: (path: string) => Response | undefined) => {
  const original = globalThis.fetch;
  onTestFinished(() => {
    globalThis.fetch = original;
  });
  globalThis.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href);
    const response = answer(url.pathname);
    return response === undefined ? original(input, init) : Promise.resolve(response);
  };
};

const badGateway = () => new Response("Bad Gateway", { status: 502 });

const render = (element: ReactNode) => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  onTestFinished(() => {
    flushSync(() => root.unmount());
    host.remove();
  });
  flushSync(() => root.render(element));
};

/** A server whose change stream and page reads the test makes fail apart from each other. */
const startServer = () => {
  const streams = new Set<ReadableStreamDefaultController>();
  const server = {
    /** Whether the change stream opens. */
    streaming: true,
    /** Answers one read of the page. */
    read: async (_path: string) => {},
    /** How many reads of the page were sent. */
    reads: 0,
    /** How many times the change stream opened. */
    opened: 0,
    /** Ends the open streams, as a restart does, and resolves when each one opened again. */
    restart: async () => {
      const reopened = server.opened + streams.size;
      for (const stream of streams) stream.close();
      streams.clear();
      await expect.poll(() => server.opened).toBe(reopened);
    },
  };
  serve((path) => {
    if (path !== "/api/changes") return undefined;
    if (!server.streaming) return badGateway();
    let current: ReadableStreamDefaultController;
    return new Response(
      new ReadableStream({
        start: (controller) => {
          current = controller;
          streams.add(controller);
          server.opened += 1;
        },
        cancel: () => void streams.delete(current),
      }),
    );
  });
  return server;
};

const fail = async () => {
  // Leaves the browser responsive when a page loads without end, so that its test can fail.
  await new Promise((resolve) => setTimeout(resolve, 5));
  throw new Error("Bad Gateway");
};

type Screen = (props: ErrorComponentProps) => ReactNode;

const pageOptions = (server: ReturnType<typeof startServer>, errorComponent: Screen) => ({
  loader: ({ location: { pathname } }: { readonly location: { readonly pathname: string } }) => {
    server.reads += 1;
    return server.read(pathname);
  },
  component: () => <h1>Board</h1>,
  errorComponent,
  pendingComponent: RoutePending,
  pendingMs: 10,
  pendingMinMs: 0,
});

const renderRoutes = (client: QueryClient, routes: AnyRoute) => {
  const router = createRouter({
    routeTree: routes,
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return router;
};

/** Opens the shell's change stream, and waits for it when the server has one. */
const connectShell = async (server: ReturnType<typeof startServer>, client: QueryClient) => {
  onTestFinished(connectChanges(client));
  if (server.streaming) await expect.poll(() => server.opened).toBe(1);
};

/** Opens a page of `server` that shows `errorComponent` when its read fails. */
const openPage = async (server: ReturnType<typeof startServer>, errorComponent: Screen) => {
  const client = new QueryClient();
  // The root's error screen replaces the shell, which has the stream of every other page.
  if (errorComponent !== Unreachable) await connectShell(server, client);
  renderRoutes(client, createRootRoute(pageOptions(server, errorComponent)));
};

/** Opens `/` of an app that also has the page `/other`, and returns the function that navigates. */
const openPages = async (server: ReturnType<typeof startServer>) => {
  const client = new QueryClient();
  await connectShell(server, client);
  const root = createRootRoute();
  const router = renderRoutes(
    client,
    root.addChildren(
      ["/", "/other"].map((path) =>
        createRoute({ getParentRoute: () => root, path, ...pageOptions(server, RouteError) }),
      ),
    ),
  );
  return (to: string) => router.navigate({ to });
};

const board = () => page.getByRole("heading", { name: "Board" });

const screens = [
  ["a page", RouteError],
  ["a configuration page", ConfigurationUnavailable],
  ["the app", Unreachable],
] as const;

// Catches a page opened during a restart of the server that waits for a click after it.
it.each(screens)("loads %s again when the connection comes back", async (_, screen) => {
  const server = startServer();
  server.streaming = false;
  server.read = fail;
  await openPage(server, screen);
  await expect.element(page.getByText("Bad Gateway")).toBeVisible();
  expect(server.reads).toBe(1);
  server.read = async () => {};
  server.streaming = true;
  await expect.element(board()).toBeVisible();
});

// Catches a page that waits for a disconnection when its read failed after the server came back.
it.each(screens)(
  "loads %s again when the server came back before its read failed",
  async (_, screen) => {
    const server = startServer();
    server.read = async () => {
      if (server.reads === 1) await fail();
    };
    await openPage(server, screen);
    await expect.element(board()).toBeVisible();
    expect(server.reads).toBe(2);
  },
);

// Catches a page that stays on its error when the server restarts again during the second read.
it.each(screens)("loads %s again after an outage during its second read", async (_, screen) => {
  const server = startServer();
  let failSecond = () => {};
  server.read = async () => {
    if (server.reads === 1) await fail();
    if (server.reads > 2) return;
    await new Promise<void>((resolve) => {
      failSecond = resolve;
    });
    await fail();
  };
  await openPage(server, screen);
  await expect.poll(() => server.reads).toBe(2);
  await expect.element(page.getByText(loadingPage)).toBeVisible();
  await server.restart();
  failSecond();
  await expect.element(board()).toBeVisible();
  expect(server.reads).toBe(3);
});

// Catches a page that loads without end when its read keeps failing while the server is up.
it.each(screens)(
  "loads %s once more per outage while its read keeps failing",
  async (_, screen) => {
    const server = startServer();
    server.read = fail;
    await openPage(server, screen);
    await expect.poll(() => server.reads).toBe(2);
    // Leaves the time for the reads of a loop.
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(server.reads).toBe(2);
    await server.restart();
    await expect.poll(() => server.reads).toBe(3);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(server.reads).toBe(3);
    server.read = async () => {};
    await page.getByRole("button", { name: /^(Retry|Try again)$/u }).click();
    await expect.element(board()).toBeVisible();
  },
);

// Catches a page that loads again by itself each time the member comes back to it, and a limit that
// one failed page uses up for the others.
it("loads each failed page again once per outage, whatever page was open in between", async () => {
  const server = startServer();
  const paths: string[] = [];
  server.read = async (path) => {
    paths.push(path);
    await fail();
  };
  const open = await openPages(server);
  await expect.poll(() => paths).toEqual(["/", "/"]);
  await open("/other");
  await expect.poll(() => paths).toEqual(["/", "/", "/other", "/other"]);
  await open("/");
  // Leaves the time for a second read.
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(paths).toEqual(["/", "/", "/other", "/other", "/"]);
  await server.restart();
  await expect.poll(() => paths).toEqual(["/", "/", "/other", "/other", "/", "/"]);
});

// Catches a reconnection that reads the page a second time while its first read is still out.
it("waits for the read of the next page before it loads that page again", async () => {
  const server = startServer();
  let failHeld = () => {};
  const paths: string[] = [];
  server.read = async (path) => {
    paths.push(path);
    if (path === "/other" && !paths.slice(0, -1).includes(path)) {
      await new Promise<void>((resolve) => {
        failHeld = resolve;
      });
    }
    await fail();
  };
  const open = await openPages(server);
  await expect.poll(() => paths).toEqual(["/", "/"]);
  await expect.element(page.getByText("Bad Gateway")).toBeVisible();
  const opened = open("/other");
  await expect.poll(() => paths).toEqual(["/", "/", "/other"]);
  await server.restart();
  // Leaves the time for a second read.
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(paths).toEqual(["/", "/", "/other"]);
  failHeld();
  await opened;
  await expect.poll(() => paths).toEqual(["/", "/", "/other", "/other"]);
});

// Catches an error screen that keeps asking an instance that came back with another release. It is
// the last test, because a mismatch is final for the page.
it("shows the version mismatch when the instance comes back with another release", async () => {
  let streams = 0;
  serve((path) => {
    if (path === "/api/versions") return badGateway();
    if (path === "/api/auth/session") return badGateway();
    if (path !== "/api/changes") return undefined;
    streams += 1;
    return Response.json(
      {
        code: "api.version_mismatch",
        data: { server: "99.0.0", client: webRelease },
        message: "This page and this instance must have the same version.",
      },
      { status: 426 },
    );
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const router = createRouter({
    routeTree,
    context: { queryClient: client },
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await versionHandshake.check(() => Promise.reject(new Error("Bad Gateway")));
  render(
    <VersionGate>
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </VersionGate>,
  );
  await expect
    .element(page.getByText("this instance runs usine 99.0.0", { exact: false }))
    .toBeVisible();
  // The stream asks again a second after a failure.
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  expect(streams).toBe(1);
});
