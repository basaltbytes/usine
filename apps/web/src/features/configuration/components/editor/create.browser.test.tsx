// @module-tag timing
import { adminGrants, sessionJsonOf } from "~/lib/testing/access";
import { capabilitiesQuery } from "~/lib/configuration/capabilities";
import { capabilitiesFixture, configurationFixture } from "~/lib/configuration/fixture";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { ConfigurationView } from "@usine/api/configuration";
import { Schema } from "effect";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { commands, page } from "vitest/browser";
import { routeTree } from "~/route-tree.gen";
import "~/index.css";

declare module "vitest/browser" {
  interface BrowserCommands {
    accessResponses: (configuration: string, session: string) => Promise<void>;
    bindingEditorResponses: (configuration: string) => Promise<void>;
  }
}

const button = (name: string) => page.getByRole("button", { name, exact: true });

it("opens a new role binding as text with the member that the page chose", async () => {
  const configuration = JSON.stringify(
    Schema.encodeSync(ConfigurationView)(configurationFixture()),
  );
  await commands.configurationEditorResponses([], configuration);
  await commands.accessResponses(configuration, sessionJsonOf(JSON.stringify(adminGrants)));
  await commands.bindingEditorResponses(configuration);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(capabilitiesQuery().queryKey, capabilitiesFixture());
  const router = createRouter({
    routeTree,
    context: { queryClient: client },
    history: createMemoryHistory({
      initialEntries: ["/configuration/access?member=olivia-operator"],
    }),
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
    await page.getByRole("textbox", { name: "Name", exact: true }).fill("olivia-viewer");
    await button("Continue").click();
    await expect
      .element(page.getByRole("combobox", { name: "Member", exact: true }))
      .toHaveValue("2");
    await button("Edit as text").click();
    await expect
      .element(page.getByRole("textbox", { name: "Configuration text", exact: true }))
      .toHaveValue(expect.stringContaining("member: 2"));
  } finally {
    flushSync(() => root.unmount());
    client.clear();
    host.remove();
  }
});
