import { changes } from "~/lib/query-changes";
import { queryOptions } from "@tanstack/react-query";
import { providersApi } from "~/lib/api";

export const providersQuery = () =>
  queryOptions({
    queryKey: ["provider-connections"],
    queryFn: () => providersApi((client) => client.status()),
    refetchInterval: (query) =>
      query.state.data?.logins.some(
        ({ state }) => state.status === "starting" || state.status === "authorizing",
      ) === true
        ? 2000
        : 60000,
    meta: {
      refreshLabel: "Provider connections",
      changes: changes.kind("configuration", "worker"),
    },
  });
