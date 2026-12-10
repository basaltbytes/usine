import { queryOptions } from "@tanstack/react-query";
import { authApi } from "~/lib/api";
export const tokensQuery = () =>
  queryOptions({
    queryKey: ["tokens"],
    queryFn: () => authApi((client) => client.tokens()),
  });
