import type { ConversationId } from "@usine/core/conversation";
import { createContext, type ReactNode, useContext, useState } from "react";
import { type ConversationFilter, noFilter } from "~/lib/conversations/filter";

type FilterState = {
  readonly filter: ConversationFilter;
  /** The conversations read since the filter last changed, while it lists only unread ones. */
  readonly readUnderFilter: ReadonlySet<ConversationId>;
};

type FilterContextValue = FilterState & {
  readonly setFilter: (filter: ConversationFilter) => void;
  /** Keeps a conversation that the member just read in an unread list until the filter changes. */
  readonly keepRead: (id: ConversationId) => void;
};

const initial: FilterState = { filter: noFilter, readUnderFilter: new Set() };

const FilterContext = createContext<FilterContextValue>({
  ...initial,
  setFilter: () => {},
  keepRead: () => {},
});

type ConversationFilterProviderProps = { readonly children: ReactNode };

/** Holds the inbox's filter while the app is open, for its sheet and its full page. */
export const ConversationFilterProvider = ({ children }: ConversationFilterProviderProps) => {
  const [state, setState] = useState(initial);
  const setFilter = (filter: ConversationFilter) => setState({ ...initial, filter });
  const keepRead = (id: ConversationId) =>
    setState((current) =>
      current.filter.unread
        ? { ...current, readUnderFilter: new Set([...current.readUnderFilter, id]) }
        : current,
    );
  return <FilterContext value={{ ...state, setFilter, keepRead }}>{children}</FilterContext>;
};

export const useConversationFilter = () => useContext(FilterContext);
