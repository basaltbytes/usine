import { useQuery } from "@tanstack/react-query";
import { useWithPendingArchives } from "~/hooks/use-archive-conversation";
import {
  conversationsQuery,
  unreadConversationsQuery,
  unreadCount,
} from "~/lib/conversations/queries";

/** Reads the conversation list, with the member's archive requests that wait for an answer. */
export const useConversations = () => {
  const withPending = useWithPendingArchives();
  return useQuery({ ...conversationsQuery(), select: withPending });
};

/**
 * Reads how many conversations are unread, without those that a pending archive request marks read.
 * It finds them in the cached list and never loads the list.
 */
export const useUnreadConversations = (): number => {
  const withPending = useWithPendingArchives();
  const { data } = useQuery(unreadConversationsQuery());
  const { data: list } = useQuery({ ...conversationsQuery(), enabled: false });
  const read = list === undefined ? 0 : unreadCount(list) - unreadCount(withPending(list));
  return Math.max(0, (data?.count ?? 0) - read);
};
