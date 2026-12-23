import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { ConversationId } from "@usine/core/conversation";
import { conversationApi } from "~/lib/api";
import { conversationsQuery, unreadConversationsQuery } from "~/lib/conversations/queries";

type ArchiveVariables = {
  readonly conversation: ConversationId;
  /** Whether to archive the conversation, or to unarchive it. */
  readonly archived: boolean;
};

/**
 * Archives or unarchives a conversation for the signed-in member. Neither sends a change notice,
 * so the list and the unread count read again after it.
 */
export const useArchiveConversation = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ conversation, archived }: ArchiveVariables) => {
      const params = { conversation };
      await conversationApi((client) =>
        archived
          ? client.archiveConversation({ params })
          : client.unarchiveConversation({ params }),
      );
    },
    onSuccess: () =>
      Promise.all(
        [conversationsQuery(), unreadConversationsQuery()].map(({ queryKey }) =>
          queryClient.invalidateQueries({ queryKey }),
        ),
      ),
  });
};
