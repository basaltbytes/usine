import type { MessageEntry } from "@usine/core/message";
import { Schema } from "effect";
import { entries } from "./entry.ts";

// The notices that a conversation shows between its turns.

/** The data of each conversation notice, by code. */
export const conversationNoticeData = {
  "conversation.session_restarted": Schema.Struct({}),
  "conversation.session_restarted_without_messages": Schema.Struct({}),
  "conversation.session_unconfirmed": Schema.Struct({}),
};

/** A code of a conversation notice. */
export type ConversationNoticeCode = keyof typeof conversationNoticeData;

/** The catalog entries of the conversation notices, one per code. */
export const conversationNoticeEntries: {
  readonly [Code in ConversationNoticeCode]: MessageEntry<
    (typeof conversationNoticeData)[Code]["Type"]
  >;
} = entries(conversationNoticeData, {
  "conversation.session_restarted": {
    template:
      "The supervisor started a new session. Earlier messages were sent again, without tool results.",
  },
  "conversation.session_restarted_without_messages": {
    template:
      "The supervisor started a new session without the earlier messages, because the latest one is too long to send again.",
  },
  "conversation.session_unconfirmed": {
    template:
      "The turn ended before the supervisor confirmed its new session. Earlier messages might not have been sent again.",
  },
});
