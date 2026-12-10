import { queryOptions } from "@tanstack/react-query";
import { authApi } from "~/lib/api";
export const membersQuery = () =>
  queryOptions({
    queryKey: ["members"],
    queryFn: () => authApi((client) => client.members()),
  });
