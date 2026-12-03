import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterContextProvider } from "@tanstack/react-router";
import { administratorPermissions } from "@usine/core/access";
import { ReadyOverview } from "@usine/orchestrator/operator";
import { renderToStaticMarkup } from "react-dom/server";
import { assert, describe, it } from "vitest";
import { AppSidebar } from "~/components/app-sidebar";
import { SidebarProvider } from "~/components/ui/sidebar";
import { conversationStatusQuery } from "~/lib/conversations/queries";
import { overviewQuery } from "~/lib/overview";
import { PermissionsContext } from "~/lib/permissions";
import { deskFixture } from "~/lib/desk/fixture";
import { routeTree } from "~/route-tree.gen";

const { overview } = deskFixture(Date.parse("2026-10-20T10:00:00.000Z"));

/**
 * Renders the sidebar for an instance admin with `webPages` and the supervisor's `status`, and
 * returns its link targets.
 */
const links = (
  webPages: "all" | "essential",
  status: "ready" | "setup-required" = "setup-required",
) => {
  const queryClient = new QueryClient();
  queryClient.setQueryData(overviewQuery().queryKey, ReadyOverview.make({ ...overview, webPages }));
  queryClient.setQueryData(
    conversationStatusQuery().queryKey,
    status === "ready"
      ? { state: "ready", reason: null, placement: "container", tools: "read", refusal: null }
      : {
          state: "setup-required",
          reason: "No supervisor is configured. Set settings.supervisor.",
          placement: "container",
          tools: "read",
          refusal: null,
        },
  );
  const router = createRouter({
    routeTree,
    context: { queryClient },
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const html = renderToStaticMarkup(
    <PermissionsContext.Provider value={administratorPermissions}>
      <QueryClientProvider client={queryClient}>
        <RouterContextProvider router={router}>
          <SidebarProvider>
            <AppSidebar
              projects={overview.projects}
              view="desk"
              project={undefined}
              needsYou={new Map()}
              needsYouTotal={0}
              runningTotal={0}
              live
            />
          </SidebarProvider>
        </RouterContextProvider>
      </QueryClientProvider>
    </PermissionsContext.Provider>,
  );
  return {
    hrefs: [...html.matchAll(/href="([^"]+)"/gu)].map(([, href]) => href),
    text: html.replaceAll(/<[^>]+>/gu, " ").replaceAll(/\s+/gu, " "),
  };
};

describe("AppSidebar", () => {
  it("lists Conversations, Configuration, Members, and Tokens with every page", () => {
    const { hrefs, text } = links("all");
    assert.includeMembers(hrefs, [
      "/",
      "/conversations",
      "/configuration/settings",
      "/members",
      "/tokens",
      "/projects/basaltbytes-usine",
      "/projects/basaltbytes-usine/tasks",
    ]);
    assert.include(text, "Sign out");
  });

  it("keeps Overview, boards, tasks, and Sign out for an admin with the essential pages", () => {
    const { hrefs, text } = links("essential");
    assert.sameMembers(
      [...new Set(hrefs)],
      ["/", "/projects/basaltbytes-usine", "/projects/basaltbytes-usine/tasks"],
    );
    assert.notInclude(text, "Configuration");
    assert.notInclude(text, "Conversations");
    assert.include(text, "Overview");
    assert.include(text, "Sign out");
  });

  it("lists Conversations with the essential pages once the supervisor is ready", () => {
    const { hrefs, text } = links("essential", "ready");
    assert.sameMembers(
      [...new Set(hrefs)],
      ["/", "/conversations", "/projects/basaltbytes-usine", "/projects/basaltbytes-usine/tasks"],
    );
    assert.include(text, "Conversations");
    assert.notInclude(text, "Configuration");
  });
});
