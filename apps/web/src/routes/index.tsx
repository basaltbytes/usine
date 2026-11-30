import type { QueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { Desk } from "~/features/overview/overview.page";
import { statisticsQuery } from "~/lib/statistics/queries";
import { deskQuery } from "~/lib/desk/queries";
import { overviewQuery } from "~/lib/overview";
import { canReadOverview, sessionQuery } from "~/lib/permissions";
import { RouteError, RoutePending } from "~/components/route-status";

/** Loads the default Statistics window, which `settings.web_pages: essential` hides. */
const loadStatistics = async (queryClient: QueryClient) => {
  const { permissions } = await queryClient.ensureQueryData(sessionQuery());
  if (!canReadOverview(permissions)) return;
  const { webPages } = await queryClient.ensureQueryData(overviewQuery());
  if (webPages === "all") await queryClient.ensureQueryData(statisticsQuery("30d"));
};

export const Route = createFileRoute("/")({
  loader: async ({ context: { queryClient } }) => {
    await Promise.all([
      queryClient.ensureQueryData(deskQuery()),
      // Statistics failures remain visible in their section without hiding the overview.
      Promise.allSettled([loadStatistics(queryClient)]),
    ]);
  },
  pendingComponent: RoutePending,
  errorComponent: RouteError,
  component: Desk,
});
