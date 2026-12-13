// @module-tag timing
import { seedViews } from "~/features/projects/views-fixture";
import { accessOf } from "~/lib/testing/access";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { InstanceScope, PermissionGrant } from "@usine/core/access";
import { ReadyOverview } from "@usine/api/overview";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { AccessContext } from "~/lib/permissions";
import { useShowsView } from "./use-web-pages";

const Configuration = () => <p>{useShowsView("configuration") ? "shown" : "hidden"}</p>;

/** Renders `Configuration` for a member with `permissions`, and returns each request path. */
const render = async (
  permissions: ReadonlyArray<PermissionGrant>,
  seed: (client: QueryClient) => void,
  expected: string,
) => {
  const requests: Array<string> = [];
  const fetch = vi.fn(async (input: RequestInfo | URL) => {
    requests.push(new URL(String(input), globalThis.location.href).pathname);
    return Response.json({ message: "Not in this test" }, { status: 404 });
  });
  vi.stubGlobal("fetch", fetch);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  seed(client);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    flushSync(() =>
      root.render(
        <AccessContext.Provider value={accessOf(permissions)}>
          <QueryClientProvider client={client}>
            <Configuration />
          </QueryClientProvider>
        </AccessContext.Provider>,
      ),
    );
    await expect.element(page.getByText(expected, { exact: true })).toBeVisible();
    await new Promise((resolve) => setTimeout(resolve, 50));
    return requests;
  } finally {
    flushSync(() => root.unmount());
    client.clear();
    host.remove();
    vi.unstubAllGlobals();
  }
};

it("shows every page without requesting the overview for a member who can't read it", async () => {
  const requests = await render([], () => {}, "shown");
  expect(requests).toEqual([]);
});

it("hides configuration when the overview carries the essential pages", async () => {
  await render(
    [PermissionGrant.make({ permission: "read", scope: InstanceScope.make() })],
    (client) =>
      seedViews(
        client,
        ReadyOverview.make({ projects: [], loops: [], needsYou: [], webPages: "essential" }),
      ),
    "hidden",
  );
});
