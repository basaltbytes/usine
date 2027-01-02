import { adminAccess } from "~/lib/testing/access";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterContextProvider } from "@tanstack/react-router";
import { ReadyOverview } from "@usine/api/overview";
import { renderToStaticMarkup } from "react-dom/server";
import { assert, describe, it } from "vitest";
import { AppSidebar } from "~/components/app-sidebar";
import { SidebarProvider } from "~/components/ui/sidebar";
import { conversationStatusQuery } from "~/lib/conversations/queries";
import { overviewQuery } from "~/lib/overview";
import { AccessContext } from "~/lib/permissions";
import { deskFixture } from "~/lib/desk/fixture";
import { routeTree } from "~/route-tree.gen";
import { navigationView } from "~/lib/testing/views";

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
  queryClient.setQueryData(
    overviewQuery().queryKey,
    navigationView(ReadyOverview.make({ ...overview, webPages })),
  );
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
    <AccessContext.Provider value={adminAccess}>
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
              running={[]}
              openRun={undefined}
              live
            />
          </SidebarProvider>
        </RouterContextProvider>
      </QueryClientProvider>
    </AccessContext.Provider>,
  );
  return {
    hrefs: [...html.matchAll(/href="([^"]+)"/gu)].map(([, href]) => href ?? ""),
    text: html.replaceAll(/<[^>]+>/gu, " ").replaceAll(/\s+/gu, " "),
  };
};

describe("AppSidebar", () => {
  it("lists Conversations, the Instance pages, and Tokens with every page", () => {
    const { hrefs, text } = links("all");
    assert.includeMembers(hrefs, [
      "/",
      "/conversations",
      "/configuration/settings",
      "/members",
      "/tokens",
      "/projects/new",
      "/projects/basaltbytes-usine",
      "/projects/basaltbytes-usine/tasks",
    ]);
    assert.include(text, "Sign out");
  });

  // Catches a page that is missing, listed twice, or out of order.
  it("lists All tasks, Board, Loops, and Settings under a project, in this order", () => {
    const { hrefs, text } = links("all");
    assert.include(text, "All tasks Board Loops Settings");
    assert.deepStrictEqual(
      hrefs.filter((href) => href.startsWith("/projects/basaltbytes-usine")),
      [
        "/projects/basaltbytes-usine/tasks",
        "/projects/basaltbytes-usine",
        "/projects/basaltbytes-usine/loops",
        // One Settings row for the General, Access, and History tabs.
        "/projects/basaltbytes-usine/settings",
      ],
    );
  });

  it("lists Agents, Workers, Plugins, Members, and Settings under Instance", () => {
    const { hrefs, text } = links("all");
    assert.deepStrictEqual(
      hrefs.filter((href) => href.startsWith("/configuration") || href === "/members"),
      [
        "/configuration/agents",
        "/configuration/workers",
        "/configuration/plugins",
        "/members",
        "/configuration/settings",
      ],
    );
    assert.include(text, "Instance");
    assert.notInclude(text, "Configuration");
  });

  it("keeps Overview, boards, tasks, loops, and Sign out for an admin with the essential pages", () => {
    const { hrefs, text } = links("essential");
    assert.sameMembers(
      [...new Set(hrefs)],
      [
        "/",
        "/projects/basaltbytes-usine",
        "/projects/basaltbytes-usine/tasks",
        "/projects/basaltbytes-usine/loops",
      ],
    );
    assert.notInclude(text, "Instance");
    assert.notInclude(text, "New project");
    assert.notInclude(text, "Conversations");
    assert.include(text, "Overview");
    assert.include(text, "Sign out");
  });

  it("keeps only All tasks, Board, and Loops under a project with the essential pages", () => {
    const { hrefs, text } = links("essential");
    assert.deepStrictEqual(
      hrefs.filter((href) => href.startsWith("/projects/")),
      [
        "/projects/basaltbytes-usine/tasks",
        "/projects/basaltbytes-usine",
        "/projects/basaltbytes-usine/loops",
      ],
    );
    for (const page of ["All tasks", "Board", "Loops"]) assert.include(text, page);
    for (const page of ["Access", "History", "Settings"]) assert.notInclude(text, page);
  });

  it("lists Conversations with the essential pages once the supervisor is ready", () => {
    const { hrefs, text } = links("essential", "ready");
    assert.sameMembers(
      [...new Set(hrefs)],
      [
        "/",
        "/conversations",
        "/projects/basaltbytes-usine",
        "/projects/basaltbytes-usine/tasks",
        "/projects/basaltbytes-usine/loops",
      ],
    );
    assert.include(text, "Conversations");
    assert.notInclude(text, "Instance");
  });
});
