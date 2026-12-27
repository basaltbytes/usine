// @module-tag timing
import { adminGrants, sessionJsonOf } from "~/lib/testing/access";
import { capabilitiesQuery } from "~/lib/configuration/capabilities";
import { capabilitiesFixture, configurationFixture } from "~/lib/configuration/fixture";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { GitHubUserId, InstanceScope, RoleBinding } from "@usine/core/access";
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

const mount = async (path: string) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(capabilitiesQuery().queryKey, capabilitiesFixture());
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
  };
  return { router, unmount };
};

it("opens a new role binding as text with the member that the page chose", async () => {
  const configuration = JSON.stringify(
    Schema.encodeSync(ConfigurationView)(configurationFixture()),
  );
  await commands.configurationEditorResponses([], configuration);
  await commands.accessResponses(configuration, sessionJsonOf(JSON.stringify(adminGrants)));
  await commands.bindingEditorResponses(configuration);
  const { unmount } = await mount("/configuration/access?member=olivia-operator");
  try {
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
    unmount();
  }
});

// Catches a form for a new role binding that opens above the view, at the last position of the
// list of bindings, and a list that then forgets that position.
it("shows the form for a member's new role binding, and keeps the place of the list", async () => {
  await page.viewport(1280, 900);
  const bindings = Array.from({ length: 41 }, (_, index) =>
    RoleBinding.make({
      name: `binding-${index}`,
      member: GitHubUserId.make(1),
      role: "admin",
      scope: InstanceScope.make(),
    }),
  );
  const configuration = JSON.stringify(
    Schema.encodeSync(ConfigurationView)(
      ConfigurationView.make({ ...configurationFixture(), bindings }),
    ),
  );
  await commands.configurationEditorResponses([], configuration);
  await commands.accessResponses(configuration, sessionJsonOf(JSON.stringify(adminGrants)));
  await commands.bindingEditorResponses(configuration);
  const { router, unmount } = await mount("/configuration/access");
  const scroller = () => {
    const element = document.querySelector("[data-scroll-root]");
    if (element === null) throw new Error("No scrolling area");
    return element;
  };
  try {
    await expect.element(page.getByText("binding-40", { exact: true })).toBeInTheDocument();
    scroller().scrollTo({ top: 950, behavior: "instant" });
    await expect.poll(() => scroller().scrollTop).toBe(950);
    await new Promise(requestAnimationFrame);
    await router.navigate({ to: "/members" });
    await page.getByRole("link", { name: "Add binding · olivia-operator" }).click();

    const name = page.getByRole("textbox", { name: "Name", exact: true });
    await expect.element(name).toBeInViewport();
    await router.navigate({ to: "/configuration/access", search: {} });
    await expect.element(name).not.toBeInTheDocument();
    // The list grows by a line while it loads, which moves its position.
    await expect.poll(() => Math.abs(scroller().scrollTop - 950)).toBeLessThan(50);
  } finally {
    unmount();
  }
});
