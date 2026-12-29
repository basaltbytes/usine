import { type QueryClient, queryOptions, skipToken } from "@tanstack/react-query";
import { Effect } from "effect";

/**
 * The addresses of the failed pages that loaded again by themselves since the connection was last
 * lost. A page's error screen mounts again after each failed load, so it can't keep its own.
 */
const recoveredPagesQuery = () =>
  queryOptions({
    queryKey: ["changes-recovered-pages"] as const,
    queryFn: skipToken,
    initialData: (): ReadonlySet<string> => new Set(),
    staleTime: Infinity,
    gcTime: Infinity,
  });

const recoveredPages = (client: QueryClient) =>
  client.getQueryCache().build(client, client.defaultQueryOptions(recoveredPagesQuery()));

/** Logs a decision without the page's address, which can have search parameters. */
const log = (message: string, fields: Readonly<Record<string, string | number>>) =>
  Effect.runSync(Effect.logInfo(message).pipe(Effect.annotateLogs(fields)));

/**
 * Loads the failed page `href` again with `load`, unless it already did since the connection was
 * last lost. So a page that keeps failing while the server is up doesn't load without end.
 */
export const recoverPage = (client: QueryClient, href: string, load: () => void) => {
  const pages = recoveredPages(client);
  const recovered = pages.state.data ?? new Set();
  if (recovered.has(href)) {
    log("Failed page keeps its error until a retry or a lost connection", {
      outcome: "suppressed",
      connection: "connected",
    });
    return;
  }
  pages.setData(new Set([...recovered, href]));
  log("Failed page loads again", { outcome: "retried", connection: "connected" });
  load();
};

/** Lets each failed page load again by itself, because the connection to the server was lost. */
export const allowPageRecovery = (client: QueryClient) => {
  const pages = recoveredPages(client);
  const count = pages.state.data?.size ?? 0;
  if (count === 0) return;
  pages.setData(new Set());
  log("Failed pages can load again after the connection returns", {
    outcome: "reset",
    connection: "disconnected",
    pages: count,
  });
};
