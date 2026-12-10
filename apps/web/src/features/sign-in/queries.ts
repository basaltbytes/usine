import { queryOptions } from "@tanstack/react-query";
import { authApi } from "~/lib/api";
export const signInQuery = () =>
  queryOptions({
    queryKey: ["sign-in"],
    queryFn: () => authApi((client) => client.info()),
  });
