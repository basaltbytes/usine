import { queryOptions, useQuery } from "@tanstack/react-query";
import type { ModelCatalog } from "@usine/core/agent/model-catalog";
import { Array } from "effect";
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

/** Returns `suggestions` in order, each ID once with its first name. */
export const uniqueSuggestions = <A extends { readonly id: string }>(
  suggestions: ReadonlyArray<A>,
): ReadonlyArray<A> => Array.dedupeWith(suggestions, (left, right) => left.id === right.id);
