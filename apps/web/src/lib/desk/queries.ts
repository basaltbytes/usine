import { queryOptions } from "@tanstack/react-query";
import { viewsApi } from "~/lib/api";

export const deskQuery = () =>
  queryOptions({
    queryKey: ["desk"] as const,
    queryFn: () => viewsApi((client) => client.desk()),
    staleTime: 30_000,
    meta: { refreshLabel: "Activity", read: { operation: "views.desk" } },
  });
