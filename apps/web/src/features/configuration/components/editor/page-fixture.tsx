import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { ReadyOverview } from "@usine/api/overview";
import type { PermissionGrant } from "@usine/core/access";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { expect } from "vitest";
import { capabilitiesQuery } from "~/lib/configuration/capabilities";
import { capabilitiesFixture, configurationFixture } from "~/lib/configuration/fixture";
import { configurationQuery } from "~/lib/configuration/queries";
import { AccessContext, sessionQuery } from "~/lib/permissions";
import { accessOf, sessionOf } from "~/lib/testing/access";
import { seedShell } from "~/lib/testing/shell";
import { routeTree } from "~/route-tree.gen";

type TestApp = {
  readonly host: HTMLDivElement;
  readonly root: Root;
  readonly client: QueryClient;
};

/** Adds an app without a page to the document, with the configuration and an empty overview cached. */
export const createApp = (): TestApp => {
  const host = document.createElement("div");
  document.body.append(host);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(capabilitiesQuery().queryKey, capabilitiesFixture());
  client.setQueryData(configurationQuery().queryKey, configurationFixture());
  seedShell(client, ReadyOverview.make({ projects: [], loops: [], needsYou: [], webPages: "all" }));
  return { host, root: createRoot(host), client };
};

/** Opens the page at `path` for a member with `permissions`, and returns its router. */
export const openPage = async (
  { root, client }: TestApp,
  path: string,
  permissions: ReadonlyArray<PermissionGrant>,
) => {
  client.setQueryData(sessionQuery().queryKey, sessionOf(permissions));
  const router = createRouter({
    routeTree,
    context: { queryClient: client },
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  await router.load();
  flushSync(() =>
    root.render(
      <AccessContext.Provider value={accessOf(permissions)}>
        <QueryClientProvider client={client}>
          <RouterProvider router={router} />
        </QueryClientProvider>
      </AccessContext.Provider>,
    ),
  );
  return router;
};

/** Waits until the app has no request running. */
export const settled = ({ client }: TestApp) =>
  expect.poll(() => client.isFetching() + client.isMutating()).toBe(0);

/** Removes the app from the document, once its requests ended. */
export const removeApp = async (app: TestApp) => {
  // A refetch that a save started is still running when a test ends: clearing the client then
  // rejects it with a CancelledError that nothing handles.
  await settled(app);
  flushSync(() => app.root.unmount());
  app.client.clear();
  app.host.remove();
};
