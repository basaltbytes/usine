import { queryOptions, type QueryClient } from "@tanstack/react-query";
import type {
  AttachmentId,
  ConversationId,
  EventSequence,
  MessageSequence,
} from "@usine/core/conversation";
import { type ConversationsView, EVENTS_PAGE, type TurnEventView } from "@usine/api/conversation";
import { computerApi, conversationApi } from "~/lib/api";

/** Whether the supervisor takes messages on this instance, and why not. */
export const conversationStatusQuery = () =>
  queryOptions({
    queryKey: ["conversation-status"],
    queryFn: () => conversationApi((client) => client.conversationStatus()),
    staleTime: 60_000,
    meta: {
      refreshLabel: "Supervisor status",
      read: { operation: "conversation.conversationStatus" },
    },
  });

/** The signed-in member's computers, by name. */
export const computersQuery = () =>
  queryOptions({
    queryKey: ["computers"],
    queryFn: () => computerApi((client) => client.computers()),
    staleTime: 60_000,
    meta: { refreshLabel: "Computers", read: { operation: "computer.computers" } },
  });

/** Read markers have no change notice, so both inbox reads refresh when the tab becomes visible. */
export const unreadConversationsQuery = () =>
  queryOptions({
    queryKey: ["unread-conversations"],
    queryFn: () => conversationApi((client) => client.unreadConversations()),
    staleTime: 30_000,
    refetchOnWindowFocus: "always",
    meta: {
      refreshLabel: "Unread conversations",
      read: { operation: "conversation.unreadConversations" },
    },
  });

export type ConversationList = typeof ConversationsView.Type;
export type ConversationRow = ConversationList["conversations"][number];

/**
 * The conversations that the member can read, latest activity first, each with its latest turn,
 * a preview of its latest message, and whether the member has read and archived it.
 */
export const conversationsQuery = () =>
  queryOptions({
    queryKey: ["conversations"],
    queryFn: () => conversationApi((client) => client.conversations({ query: {} })),
    staleTime: 30_000,
    refetchOnWindowFocus: "always",
    meta: { refreshLabel: "Conversations", read: { operation: "conversation.conversations" } },
  });

/** Returns how many conversations of `list` have unread activity. */
export const unreadCount = (list: ConversationList): number =>
  list.conversations.filter(({ unread }) => unread === true).length;

/** Returns `list` with `id` read through `through`, which clears it once that is its last message. */
export const withRead = (
  list: ConversationList,
  id: ConversationId,
  through: MessageSequence,
): ConversationList => ({
  conversations: list.conversations.map((row) =>
    row.conversation.id === id && row.lastMessage <= through ? { ...row, unread: false } : row,
  ),
});

/** Returns `list` with `id` archived or not. Archiving also marks it read, as the server does. */
export const withArchived = (
  list: ConversationList,
  id: ConversationId,
  archived: boolean,
): ConversationList => ({
  conversations: list.conversations.map((row) =>
    row.conversation.id === id ? { ...row, archived, unread: archived ? false : row.unread } : row,
  ),
});

export const conversationKey = (id: ConversationId) => ["conversation", id] as const;

export const attachmentQuery = (conversation: ConversationId, attachment: AttachmentId) =>
  queryOptions({
    queryKey: ["conversation-attachment", conversation, attachment],
    queryFn: () =>
      conversationApi((client) =>
        client.conversationAttachment({ params: { conversation, attachment } }),
      ),
    staleTime: Infinity,
    meta: {
      refreshLabel: "Conversation attachment",
      read: {
        operation: "conversation.conversationAttachment",
        params: { conversation, attachment },
      },
    },
  });

/** One conversation with its messages and turns. */
export const conversationQuery = (id: ConversationId) =>
  queryOptions({
    queryKey: conversationKey(id),
    queryFn: () =>
      conversationApi((client) => client.conversation({ params: { conversation: id } })),
    staleTime: 30_000,
    meta: {
      refreshLabel: "Conversation",
      read: { operation: "conversation.conversation", params: { conversation: id } },
    },
  });

/** The standing grants in the projects that the member can read, oldest first. */
export const grantsQuery = () =>
  queryOptions({
    queryKey: ["supervisor-grants"],
    queryFn: () => conversationApi((client) => client.supervisorGrants()),
    staleTime: 30_000,
    meta: { refreshLabel: "Standing grants", read: { operation: "conversation.supervisorGrants" } },
  });

/** The calls that members allowed or standing grants covered, latest answer first. */
export const allowedCallsQuery = () =>
  queryOptions({
    queryKey: ["supervisor-actions"],
    queryFn: () => conversationApi((client) => client.supervisorActions()),
    staleTime: 30_000,
    meta: { refreshLabel: "Allowed calls", read: { operation: "conversation.supervisorActions" } },
  });

const conversationEventsKey = (id: ConversationId) => ["conversation-events", id] as const;

/**
 * The session events of a conversation's turns. Each read asks only for the events after the last
 * cached one and appends them; a change notice for the conversation starts the next read.
 */
export const conversationEventsQuery = (queryClient: QueryClient, id: ConversationId) => {
  const key = conversationEventsKey(id);
  return queryOptions({
    queryKey: key,
    queryFn: async (): Promise<ReadonlyArray<TurnEventView>> => {
      let events: ReadonlyArray<TurnEventView> = queryClient.getQueryData(key) ?? [];
      let after: EventSequence | 0 = events.at(-1)?.sequence ?? 0;
      while (true) {
        const page = await conversationApi((client) =>
          client.conversationEvents({ params: { conversation: id }, query: { after } }),
        );
        events = [...events, ...page.events];
        if (page.events.length < EVENTS_PAGE) return events;
        after = page.next;
      }
    },
    staleTime: 30_000,
    meta: {
      refreshLabel: "Conversation events",
      read: { operation: "conversation.conversationEvents", params: { conversation: id } },
    },
  });
};
