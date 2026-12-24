import type { MessageEntry } from "@usine/core/message";
import { Schema } from "effect";
import { entries } from "./entry.ts";

// The notices that a conversation shows between its turns.

/** The data of each conversation notice, by code. */
export const conversationNoticeData = {
  "conversation.session_restarted": Schema.Struct({}),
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
});
