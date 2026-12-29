import { useQuery } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { useEffect, useRef } from "react";
import { connectionQuery } from "~/lib/changes";

/** Loads the failed route again when the page's lost connection to the server comes back. */
export const useRetryOnReconnect = () => {
  const router = useRouter();
  const { data: connection } = useQuery(connectionQuery());
  const lost = useRef(false);
  // oxlint-disable-next-line usine/no-unreasoned-effect -- Reload the router when the server's change stream reconnects.
  useEffect(() => {
    if (connection === "disconnected") lost.current = true;
    if (connection !== "connected" || !lost.current) return;
    lost.current = false;
    void router.invalidate();
  }, [connection, router]);
};
