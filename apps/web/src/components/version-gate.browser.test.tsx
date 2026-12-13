// @module-tag timing
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { commands, page } from "vitest/browser";
import { VersionGate } from "~/components/version-gate";
import { Button } from "~/components/ui/button";
import { readVersions, viewsApi } from "~/lib/api";
import { createVersionHandshake, versionHandshake, webRelease } from "~/lib/version";
import { routeTree } from "~/route-tree.gen";
import "~/index.css";

declare module "vitest/browser" {
  interface BrowserCommands {
    versionsResponse: (release: string) => Promise<void>;
    versionMismatchResponses: (server: string, client: string) => Promise<void>;
    recordRequests: () => Promise<void>;
    recordedRequests: () => Promise<Array<string>>;
  }
}

const otherRelease = `${webRelease}-other`;
const unmounts: Array<() => void> = [];

afterEach(() => {
  for (const unmount of unmounts.splice(0)) unmount();
  vi.restoreAllMocks();
});

const mount = (element: ReactNode) => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  flushSync(() => root.render(element));
  unmounts.push(() => {
    flushSync(() => root.unmount());
    host.remove();
  });
};

/** Returns the whole web UI, as `main.tsx` renders it, at `/`. */
const app = () => {
  const queryClient = new QueryClient();
  const router = createRouter({
    routeTree,
    context: { queryClient },
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  unmounts.push(() => queryClient.clear());
  return (
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  );
};

const mismatchSentence = (server: string) =>
  `This page is usine ${webRelease}, and this instance runs usine ${server}.`;

it("shows the version-mismatch screen to an instance of another release, and sends it no other request", async () => {
  await commands.versionsResponse(otherRelease);
  await commands.recordRequests();
  const handshake = createVersionHandshake();
  const checked = handshake.check(readVersions);
  mount(<VersionGate handshake={handshake}>{app()}</VersionGate>);
  await checked;
  await expect
    .element(page.getByText(mismatchSentence(otherRelease), { exact: false }))
    .toBeVisible();
  await expect.element(page.getByRole("button", { name: "Reload" })).toBeVisible();
  // Leaves the time to send any request that a mounted page would send on its first render.
  await new Promise((resolve) => setTimeout(resolve, 500));
  const requested = (await commands.recordedRequests())
    .map((url) => new URL(url).pathname)
    .filter((path) => path.startsWith("/api/"));
  expect(requested).toEqual(["/api/versions"]);
});

it("renders the app, which then sends its requests, when the instance has this release", async () => {
  await commands.versionsResponse(webRelease);
  const fetches = vi.spyOn(globalThis, "fetch");
  const handshake = createVersionHandshake();
  const checked = handshake.check(readVersions);
  mount(<VersionGate handshake={handshake}>{app()}</VersionGate>);
  await checked;
  const paths = () =>
    fetches.mock.calls.map(([input]) =>
      input instanceof Request ? new URL(input.url).pathname : new URL(input).pathname,
    );
  await expect.poll(paths).toContain("/api/auth/session");
  expect(paths()[0]).toBe("/api/versions");
  const sent = fetches.mock.calls.map(([input, init]) =>
    new Headers(input instanceof Request ? input.headers : init?.headers).get(
      "x-usine-api-version",
    ),
  );
  expect(new Set(sent)).toEqual(new Set([webRelease]));
});

it("reloads the page from the screen's Reload button, which loads the UI that the instance serves", async () => {
  const reload = vi.fn<() => void>();
  const handshake = createVersionHandshake();
  handshake.mismatch(otherRelease);
  mount(
    <VersionGate handshake={handshake} reload={reload}>
      <p>App</p>
    </VersionGate>,
  );
  await expect
    .element(page.getByText(mismatchSentence(otherRelease), { exact: false }))
    .toBeVisible();
  expect(page.getByText("App").query()).toBeNull();
  expect(reload).not.toHaveBeenCalled();
  await page.getByRole("button", { name: "Reload" }).click();
  expect(reload).toHaveBeenCalledOnce();
});

it("tells the desktop app to install the instance's release, without a reload", async () => {
  const handshake = createVersionHandshake();
  handshake.mismatch(otherRelease);
  mount(
    <VersionGate handshake={handshake} app="desktop">
      <p>App</p>
    </VersionGate>,
  );
  await expect
    .element(page.getByText(`Install the usine app ${otherRelease}`, { exact: false }))
    .toBeVisible();
  expect(page.getByRole("button", { name: "Reload" }).query()).toBeNull();
});

const Reader = () => (
  <Button onClick={() => void viewsApi((client) => client.attention()).catch(() => undefined)}>
    Read
  </Button>
);

it("shows the version-mismatch screen when the instance refuses a request in the middle of a session", async () => {
  await commands.versionsResponse(webRelease);
  await commands.versionMismatchResponses(otherRelease, webRelease);
  await versionHandshake.check(readVersions);
  mount(
    <VersionGate>
      <Reader />
    </VersionGate>,
  );
  await page.getByRole("button", { name: "Read" }).click();
  await expect
    .element(page.getByText(mismatchSentence(otherRelease), { exact: false }))
    .toBeVisible();
  expect(page.getByRole("button", { name: "Read" }).query()).toBeNull();
});
