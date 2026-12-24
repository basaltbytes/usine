import {
  type MutationState,
  useMutation,
  useMutationState,
  useQueryClient,
} from "@tanstack/react-query";
import type { ConversationId } from "@usine/core/conversation";
import { conversationApi } from "~/lib/api";
import {
  type ConversationList,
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
 * Archives or unarchives a conversation for the signed-in member. The requests reach the server one
 * at a time, in the order the member made them. The cache changes only once the server has answered;
 * `useWithPendingArchives` shows a request before that. Neither request sends a change notice, so
 * the list and the unread count read again after it.
 */
export const useArchiveConversation = () => {
  const queryClient = useQueryClient();
  const listKey = conversationsQuery().queryKey;
  const countKey = unreadConversationsQuery().queryKey;
  return useMutation({
    mutationKey,
    scope: { id: "archive-conversation" },
    mutationFn: async ({ conversation, archived }: ArchiveVariables) => {
      const params = { conversation };
      await conversationApi((client) =>
        archived
          ? client.archiveConversation({ params })
          : client.unarchiveConversation({ params }),
      );
    },
    // The request stops being pending before the reads that follow it answer.
    onSuccess: async (_answer, { conversation, archived }) => {
      await Promise.all(
        [listKey, countKey].map((queryKey) => queryClient.cancelQueries({ queryKey })),
      );
      const list = queryClient.getQueryData(listKey);
      if (list === undefined) return;
      const next = withArchived(list, conversation, archived);
      const read = unreadCount(list) - unreadCount(next);
      queryClient.setQueryData(listKey, next);
      queryClient.setQueryData(
        countKey,
        (current) => current && { count: Math.max(0, current.count - read) },
      );
    },
    // The reads aren't awaited, because the mutation reports its error only after this returns.
    onSettled: () => {
      for (const queryKey of [listKey, countKey]) void queryClient.invalidateQueries({ queryKey });
    },
  });
};

/**
 * Returns a function that applies the archive requests without an answer to a list, oldest first,
 * so a read that the server answered before them doesn't undo them on screen.
 */
export const useWithPendingArchives = () => {
  const pending = useMutationState<MutationState<void, Error, ArchiveVariables>>({
    filters: { mutationKey, status: "pending" },
    select: ({ state }) => state,
  });
  return (list: ConversationList): ConversationList =>
    pending.reduce(
      (current, { variables }) =>
        variables === undefined
          ? current
          : withArchived(current, variables.conversation, variables.archived),
      list,
    );
};
