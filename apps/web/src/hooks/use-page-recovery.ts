import { useQueryClient } from "@tanstack/react-query";
import { useRouter, useRouterState } from "@tanstack/react-router";
import { useEffect } from "react";
import { recoverPage } from "~/lib/page-recovery";

/**
 * Loads the failed page again by itself when the change stream is `connected`, also when it already
 * was before the page failed.
 */
export const usePageRecovery = (connected: boolean) => {
  const client = useQueryClient();
  const router = useRouter();
  const loading = useRouterState({ select: (state) => state.isLoading });
  // oxlint-disable-next-line usine/no-unreasoned-effect -- Reload the router when the server's change stream is connected.
  useEffect(() => {
    if (!connected || loading) return;
    recoverPage(client, router.state.location.href, () => void router.invalidate());
  }, [client, connected, loading, router]);
};
