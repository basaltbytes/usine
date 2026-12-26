import type { RunSummaryView } from "@usine/api/run";
import { useQuery } from "@tanstack/react-query";
import { connectionQuery } from "~/lib/changes";

/**
 * Returns the server's line for a running run whose server restarts, or null: until its attempt
 * resumed, and while this page has no connection to the server.
 */
export const useReconnection = ({
  reconnection,
}: Pick<RunSummaryView, "reconnection">): string | null => {
  const { data: connection } = useQuery(connectionQuery());
  if (reconnection === null) return null;
  return reconnection.active || connection === "disconnected" ? reconnection.line : null;
};
