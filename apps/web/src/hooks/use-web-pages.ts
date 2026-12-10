import { type QueryClient, useQuery } from "@tanstack/react-query";
import type { WebPages } from "@usine/core/configuration";
import type { OperatorView } from "~/components/app-sidebar";
import { conversationStatusQuery } from "~/lib/conversations/queries";
import { overviewQuery } from "~/lib/overview";
import { canReadOverview, usePermissions } from "~/lib/permissions";

/**
 * The views that `settings.web_pages: essential` hides. A project's Loops pages are the `loops`
 * view, which the essential pages show.
 */
const HIDDEN_VIEWS: ReadonlySet<OperatorView> = new Set([
  "configuration",
  "project-configuration",
  "members",
  "tokens",
  "conversations",
]);

/**
 * Returns whether the web UI shows `view`'s pages, and links to them, with `webPages`. The
 * essential pages show `conversations` while the supervisor is ready.
 */
export const showsView = (
  webPages: WebPages,
  view: OperatorView,
  supervisorReady: boolean,
): boolean =>
  webPages === "all" || !HIDDEN_VIEWS.has(view) || (view === "conversations" && supervisorReady);

/** Returns whether Overview shows Statistics, and its loader requests them, with `webPages`. */
export const showsStatistics = (webPages: WebPages): boolean => webPages === "all";

/**
 * Returns whether the web UI shows the conversations view, for a loader: reads the overview and,
 * with the essential pages, the supervisor's status. A failed status read counts as not ready.
 */
export const loadShowsConversations = async (queryClient: QueryClient): Promise<boolean> => {
  const { webPages } = await queryClient.ensureQueryData(overviewQuery());
  if (webPages === "all") return true;
  const ready = await queryClient.ensureQueryData(conversationStatusQuery()).then(
    ({ state }) => state === "ready",
    () => false,
  );
  return showsView(webPages, "conversations", ready);
};

/**
 * Returns the instance's `settings.web_pages`. Returns `all` while the overview loads and for a
 * member who can't read the overview, without requesting it.
 */
const useWebPages = (): WebPages => {
  const permissions = usePermissions();
  const { data = "all" } = useQuery({
    ...overviewQuery(),
    enabled: canReadOverview(permissions),
    select: ({ webPages }) => webPages,
  });
  return data;
};

/**
 * Returns whether the supervisor is ready, observing its status only when `enabled` and the
 * essential pages apply, so that a `configuration` notice refetches it. Returns `false` while the
 * status loads, after a failed read, and with every page shown, which reads no status.
 */
export const useSupervisorReady = (enabled: boolean): boolean => {
  const permissions = usePermissions();
  const webPages = useWebPages();
  const observed = enabled && webPages === "essential" && canReadOverview(permissions);
  const { data = false, isError } = useQuery({
    ...conversationStatusQuery(),
    enabled: observed,
    select: ({ state }) => state === "ready",
  });
  return observed && data && !isError;
};

/** Returns whether the web UI shows `view`'s pages, and links to them, for this instance. */
export const useShowsView = (view: OperatorView): boolean =>
  showsView(useWebPages(), view, useSupervisorReady(view === "conversations"));
