import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { ConversationId } from "@usine/core/conversation";
import { conversationApi } from "~/lib/api";
import {
  conversationsQuery,
  unreadConversationsQuery,
  unreadCount,
  withArchived,
} from "~/lib/conversations/queries";

type ArchiveVariables = {
  readonly conversation: ConversationId;
  /** Whether to archive the conversation, or to unarchive it. */
  readonly archived: boolean;
};

const mutationKey = ["archive-conversation"];

/**
 * Archives or unarchives a conversation for the signed-in member. The list and the unread count
 * change at once, and change back if the request fails. Neither request sends a change notice, so
 * both queries read again after it.
 */
export const useArchiveConversation = () => {
  const queryClient = useQueryClient();
  const listKey = conversationsQuery().queryKey;
  const countKey = unreadConversationsQuery().queryKey;
  return useMutation({
    mutationKey,
    mutationFn: async ({ conversation, archived }: ArchiveVariables) => {
      const params = { conversation };
      await conversationApi((client) =>
        archived
          ? client.archiveConversation({ params })
          : client.unarchiveConversation({ params }),
      );
    },
    onMutate: async ({ conversation, archived }) => {
      await Promise.all(
        [listKey, countKey].map((queryKey) => queryClient.cancelQueries({ queryKey })),
      );
      const list = queryClient.getQueryData(listKey);
      const count = queryClient.getQueryData(countKey);
      if (list !== undefined) {
        const next = withArchived(list, conversation, archived);
        const read = unreadCount(list) - unreadCount(next);
        queryClient.setQueryData(listKey, next);
        if (count !== undefined)
          queryClient.setQueryData(countKey, { count: Math.max(0, count.count - read) });
      }
      return { list, count };
    },
    onError: (_error, _variables, previous) => {
      queryClient.setQueryData(listKey, previous?.list);
      queryClient.setQueryData(countKey, previous?.count);
    },
    // A read while another archive is pending would bring its row back until that one is saved.
    // The reads aren't awaited, because the mutation reports its error only after this returns.
    onSettled: () => {
      if (queryClient.isMutating({ mutationKey }) > 1) return;
      for (const queryKey of [listKey, countKey]) void queryClient.invalidateQueries({ queryKey });
    },
  });
};
