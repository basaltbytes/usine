import { queryOptions } from "@tanstack/react-query";
import { api, viewsApi } from "~/lib/api";

export const configurationQuery = () =>
  queryOptions({
    queryKey: ["configuration"] as const,
    queryFn: () => viewsApi((client) => client.configuration()),
    meta: { refreshLabel: "Configuration", read: { operation: "views.configuration" } },
    staleTime: 60_000,
  });

export const agentsQuery = () =>
  queryOptions({
    queryKey: ["agents"] as const,
    staleTime: 60_000,
    meta: { refreshLabel: "Agents", read: { operation: "operator.agents" } },
    queryFn: () => api((client) => client.agents()),
  });
