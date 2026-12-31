import type { QueryClient } from "@tanstack/react-query";
import type { FactoryOverview } from "@usine/api/overview";
import { attentionQuery, overviewQuery } from "~/lib/overview";
import { attentionView, navigationView } from "./views";

/** Caches the navigation and attention views of `overview` in `client`, which every page reads. */
export const seedShell = (client: QueryClient, overview: FactoryOverview) => {
  client.setQueryData(overviewQuery().queryKey, navigationView(overview));
  client.setQueryData(attentionQuery().queryKey, attentionView(overview));
};
