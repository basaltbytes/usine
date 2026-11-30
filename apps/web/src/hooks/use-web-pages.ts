import { useQuery } from "@tanstack/react-query";
import type { WebPages } from "@usine/config/factory";
import { overviewQuery } from "~/lib/overview";
import { canReadOverview, usePermissions } from "~/lib/permissions";

/**
 * Returns the instance's `settings.web_pages`, or `all` for a member who can't read the overview
 * and while the overview loads.
 */
export const useWebPages = (): WebPages => {
  const permissions = usePermissions();
  const { data = "all" } = useQuery({
    ...overviewQuery(),
    enabled: canReadOverview(permissions),
    select: ({ webPages }) => webPages,
  });
  return data;
};
