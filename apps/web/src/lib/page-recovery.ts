import type { QueryClient } from "@tanstack/react-query";

/**
 * The address of the failed page that each client loaded again by itself since its connection was
 * last lost. A page's error screen mounts again after each failed load, so it can't keep this.
 */
const recovered = new WeakMap<QueryClient, string>();

/**
 * Loads the failed page `href` again with `load`, unless it already did since the connection was
 * last lost. So a page that keeps failing while the server is up doesn't load without end.
 */
export const recoverPage = (client: QueryClient, href: string, load: () => void) => {
  if (recovered.get(client) === href) return;
  recovered.set(client, href);
  load();
};

/** Lets a failed page load again by itself, because the connection to the server was lost. */
export const allowPageRecovery = (client: QueryClient) => {
  recovered.delete(client);
};
