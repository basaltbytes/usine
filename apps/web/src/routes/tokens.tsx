import { createFileRoute } from "@tanstack/react-router";
import { TokensPage } from "~/features/tokens/tokens.page";
import { pluginOperationsQuery, tokensQuery } from "~/features/tokens/queries";
export const Route = createFileRoute("/tokens")({
  loader: ({ context }) => {
    // The plugin operations are optional: a member without `read` anywhere gets none.
    void context.queryClient.prefetchQuery(pluginOperationsQuery());
    return context.queryClient.ensureQueryData(tokensQuery());
  },
  component: TokensPage,
});
