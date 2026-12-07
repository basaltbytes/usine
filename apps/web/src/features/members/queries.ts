import { queryOptions } from "@tanstack/react-query";
import { api } from "~/lib/api";

/** How the instance acts on GitHub: as its GitHub App, or as a personal identity. */
export const gitHubIdentityQuery = () =>
  queryOptions({
    queryKey: ["github-identity"] as const,
    queryFn: () => api((client) => client.github()),
    // The identity changes only when the server restarts.
    staleTime: 5 * 60_000,
  });
