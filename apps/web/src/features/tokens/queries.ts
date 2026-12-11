import { queryOptions } from "@tanstack/react-query";
import { authApi, operationsApi } from "~/lib/api";
export const tokensQuery = () =>
  queryOptions({
    queryKey: ["tokens"],
    queryFn: () => authApi((client) => client.tokens()),
  });
/**
 * The operations of the loaded plugins, which a device token may list. The read's `StaleOn` is
 * `never`: they change only when the server restarts.
 */
export const pluginOperationsQuery = () =>
  queryOptions({
    queryKey: ["plugin-operations"],
    queryFn: () => operationsApi((client) => client.pluginOperations()),
    staleTime: Infinity,
  });
