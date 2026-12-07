import { useIsMutating, useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "~/lib/api";
import { deskQuery } from "~/lib/desk/queries";
import { overviewQuery } from "~/lib/overview";

const mutationKey = ["github-access-check"];

/**
 * Checks GitHub access now, then refreshes the overview and the desk. `isPending` is true while
 * any screen runs a check.
 */
export const useGitHubAccessCheck = () => {
  const queries = useQueryClient();
  const pending = useIsMutating({ mutationKey }) > 0;
  const mutation = useMutation({
    mutationKey,
    mutationFn: () => api((client) => client.checkGitHubAccess()),
    onSettled: () =>
      Promise.all(
        [overviewQuery().queryKey, deskQuery().queryKey].map((queryKey) =>
          queries.invalidateQueries({ queryKey }),
        ),
      ),
  });
  return { ...mutation, isPending: pending };
};
