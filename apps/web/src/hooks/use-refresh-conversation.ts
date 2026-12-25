import { useQueryClient } from "@tanstack/react-query";
import type { ConversationId } from "@usine/core/conversation";
import { conversationKey, conversationsQuery } from "~/lib/conversations/queries";

/** Returns a function that reads the conversation `id` and the inbox's list again. */
export const useRefreshConversation = (id: ConversationId) => {
  const queryClient = useQueryClient();
  return () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: conversationKey(id) }),
      queryClient.invalidateQueries({ queryKey: conversationsQuery().queryKey }),
    ]);
};
