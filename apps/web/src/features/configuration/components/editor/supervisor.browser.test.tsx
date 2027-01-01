// @module-tag timing
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { ReadyOverview } from "@usine/api/overview";
import { modelCatalog, suggestedModels } from "@usine/core/agent/model-catalog";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished } from "vitest";
import { commands, page } from "vitest/browser";
import { seedViews } from "~/features/projects/views-fixture";
import { capabilitiesQuery } from "~/lib/configuration/capabilities";
import {
  capabilitiesFixture,
  configurationFixture,
  configurationJson,
} from "~/lib/configuration/fixture";
import { modelCatalogQuery } from "~/lib/configuration/model-catalog";
import { configurationQuery } from "~/lib/configuration/queries";
import { AccessContext, sessionQuery } from "~/lib/permissions";
import { adminAccess, adminSession } from "~/lib/testing/access";
import { enterEffort } from "~/lib/testing/effort";
import { enterModel } from "~/lib/testing/model";
import { routeTree } from "~/route-tree.gen";
import "~/index.css";

const mountSettings = async () => {
  await commands.configurationEditorResponses([], JSON.stringify(configurationJson));
  await page.viewport(1280, 900);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(capabilitiesQuery().queryKey, capabilitiesFixture());
  client.setQueryData(modelCatalogQuery().queryKey, modelCatalog);
  client.setQueryData(configurationQuery().queryKey, configurationFixture());
  client.setQueryData(sessionQuery().queryKey, adminSession);
  seedViews(client, ReadyOverview.make({ projects: [], loops: [], needsYou: [], webPages: "all" }));
  const router = createRouter({
    routeTree,
    context: { queryClient: client },
    history: createMemoryHistory({ initialEntries: ["/configuration/settings"] }),
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  onTestFinished(async () => {
    await expect.poll(() => client.isFetching() + client.isMutating()).toBe(0);
    flushSync(() => root.unmount());
    client.clear();
    host.remove();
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

// Catches a settings editor that saves a new supervisor with another effort than the default one of
// its model, or that replaces the effort that the member set.
it.each([
  { chosen: undefined, model: "gpt-6-astra", effort: "low" },
  { chosen: "experimental", model: "gpt-6-sol", effort: "experimental" },
])("saves a new supervisor with effort $effort", async ({ chosen, model, effort }) => {
  await mountSettings();
  const control = (name: string) => page.getByRole("combobox", { name, exact: true });
  await page.getByRole("checkbox", { name: "Run a supervisor", exact: true }).click();
  await control("Supervisor harness").click();
  await page.getByRole("option", { name: "Codex", exact: true }).click();
  await expect
    .element(control("Supervisor model"))
    .toHaveTextContent(suggestedModels(modelCatalog, "codex")[0]?.label ?? "");
  await enterModel(control("Supervisor model"), "gpt-6-astra");
  await expect.element(control("Supervisor effort")).toHaveTextContent("Low");
  if (chosen !== undefined) await enterEffort(control("Supervisor effort"), chosen);
  await enterModel(control("Supervisor model"), model);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect.poll(async () => (await commands.configurationEditorRequests()).length).toBe(1);
  expect((await commands.configurationEditorRequests())[0]?.payload).toMatchObject({
    value: { settings: { supervisor: { harness: "codex", model, effort } } },
  });
});
