import { useQuery } from "@tanstack/react-query";
import type { WebPages } from "@usine/config/factory";
import type { OperatorView } from "~/components/app-sidebar";
import { overviewQuery } from "~/lib/overview";
import { canReadOverview, usePermissions } from "~/lib/permissions";

/** The views that `settings.web_pages: essential` hides. */
const HIDDEN_VIEWS: ReadonlySet<OperatorView> = new Set([
  "configuration",
  "members",
  "tokens",
  "conversations",
]);

/** Returns whether the web UI shows `view`'s pages, and links to them, with `webPages`. */
export const showsView = (webPages: WebPages, view: OperatorView): boolean =>
  webPages === "all" || !HIDDEN_VIEWS.has(view);

/** Returns whether Overview shows Statistics, and its loader requests them, with `webPages`. */
export const showsStatistics = (webPages: WebPages): boolean => webPages === "all";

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

/** Returns whether the web UI shows `view`'s pages, and links to them, for this instance. */
export const useShowsView = (view: OperatorView): boolean => showsView(useWebPages(), view);
