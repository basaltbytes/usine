// @module-tag timing
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { ReadyOverview } from "@usine/api/overview";
import { Schema } from "effect";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { commands, page } from "vitest/browser";
import { seedViews } from "~/features/projects/views-fixture";
import { capabilitiesQuery } from "~/lib/configuration/capabilities";
import {
  capabilitiesFixture,
  configurationFixture,
  configurationJson,
} from "~/lib/configuration/fixture";
import { configurationQuery } from "~/lib/configuration/queries";
import { AccessContext, sessionQuery } from "~/lib/permissions";
import { adminAccess, adminSession } from "~/lib/testing/access";
import { routeTree } from "~/route-tree.gen";
import "~/index.css";

let host: HTMLDivElement;
let root: Root;
let client: QueryClient;

beforeEach(async () => {
  await commands.configurationEditorResponses([], JSON.stringify(configurationJson));
  await commands.loopEditorResponses(JSON.stringify(configurationJson));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  client.setQueryData(capabilitiesQuery().queryKey, capabilitiesFixture());
  client.setQueryData(configurationQuery().queryKey, configurationFixture());
  client.setQueryData(sessionQuery().queryKey, adminSession);
  seedViews(client, ReadyOverview.make({ projects: [], loops: [], needsYou: [], webPages: "all" }));
});

afterEach(async () => {
  await expect.poll(() => client.isFetching() + client.isMutating()).toBe(0);
  flushSync(() => root.unmount());
  client.clear();
  host.remove();
});

const mount = async (path: string) => {
  await page.viewport(1280, 900);
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [path] }),
    context: { queryClient: client },
  });
  await router.load();
  flushSync(() =>
    root.render(
      <AccessContext.Provider value={adminAccess}>
        <QueryClientProvider client={client}>
          <RouterProvider router={router} />
        </QueryClientProvider>
      </AccessContext.Provider>,
    ),
  );
};

it.each([
  { kind: "agent", path: "/configuration/agents/developer", direct: true },
  { kind: "loop", path: "/projects/usine/loops/start-dev", direct: false },
])(
  "saves the workers of the $kind form, and none after its last one is cleared",
  async (entity) => {
    await mount(entity.path);
    const worker = (name: string) => page.getByRole("checkbox", { name, exact: true });
    const saved = async (count: number) => {
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await expect
        .poll(async () => (await commands.configurationEditorRequests()).length)
        .toBe(count);
      const request = (await commands.configurationEditorRequests())[count - 1];
      expect(request?.url).toContain(`/entities/${entity.kind}/`);
      return Schema.decodeUnknownSync(Schema.Struct({ value: Schema.JsonObject }))(request?.payload)
        .value;
    };
    const edit = page.getByRole("button", { name: "Edit", exact: true });
    if (!entity.direct) await edit.click();
    await worker("eu-1").click();
    await worker("local").click();
    expect(await saved(1)).toMatchObject({ workers: ["eu-1", "local"] });
    if (!entity.direct) await edit.click();
    await expect.element(worker("eu-1")).toBeChecked();
    await expect.element(worker("eu-2")).not.toBeChecked();
    await worker("eu-1").click();
    await worker("local").click();
    // An empty list is invalid, so an entity without targets has no `workers`.
    expect(await saved(2)).not.toHaveProperty("workers");
  },
);
