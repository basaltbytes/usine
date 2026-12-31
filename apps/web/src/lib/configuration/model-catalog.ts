import { queryOptions, useQuery } from "@tanstack/react-query";
import type { ModelCatalog } from "@usine/core/agent/model-catalog";
import { api } from "~/lib/api";

export const modelCatalogQuery = () =>
  queryOptions({
    queryKey: ["configuration-models"],
    queryFn: () => api((client) => client.configurationModels({})),
    staleTime: Infinity,
  });

const EMPTY: ModelCatalog = {};

/**
 * Returns the models and options to suggest, or an empty catalog until they load or if they fail to.
 * A form works without them: it accepts any text.
 */
export const useModelCatalog = (): ModelCatalog => useQuery(modelCatalogQuery()).data ?? EMPTY;
