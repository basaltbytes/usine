import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRouter, RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { routeTree } from "~/route-tree.gen";
import { VersionGate } from "~/components/version-gate";
import { loadClient } from "~/lib/client";
import { readVersions } from "~/lib/api";
import { versionHandshake } from "~/lib/version";
import "~/index.css";

const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: 1, staleTime: 500 } },
});
const makeRouter = () =>
  createRouter({
    routeTree,
    context: { queryClient },
    defaultPreload: "intent",
    defaultPreloadStaleTime: 0,
  });

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof makeRouter>;
  }
}

declare module "react" {
  interface CSSProperties {
    [property: `--${string}`]: string | number | undefined;
  }
}

// The page reads the instance's versions before any other request, and renders the app, which
// sends the others, only when they match.

const root = document.getElementById("root");
if (root === null) throw new Error("Missing #root mount point");
void loadClient().then(
  () => {
    const router = makeRouter();
    void versionHandshake.check(readVersions);
    createRoot(root).render(
      <StrictMode>
        <VersionGate>
          <QueryClientProvider client={queryClient}>
            <RouterProvider router={router} />
          </QueryClientProvider>
        </VersionGate>
      </StrictMode>,
    );
  },
  (error: Error) => {
    root.textContent = error.message;
  },
);
