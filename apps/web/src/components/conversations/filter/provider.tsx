import { createContext, type ReactNode, useContext, useState } from "react";
import { type ConversationFilter, noFilter } from "~/lib/conversations/filter";

type FilterState = {
  readonly filter: ConversationFilter;
  readonly setFilter: (filter: ConversationFilter) => void;
};

const FilterContext = createContext<FilterState>({ filter: noFilter, setFilter: () => {} });

type ConversationFilterProviderProps = { readonly children: ReactNode };

/** Holds the inbox's filter while the app is open, for its sheet and its full page. */
export const ConversationFilterProvider = ({ children }: ConversationFilterProviderProps) => {
  const [filter, setFilter] = useState(noFilter);
  return <FilterContext value={{ filter, setFilter }}>{children}</FilterContext>;
};

export const useConversationFilter = () => useContext(FilterContext);
