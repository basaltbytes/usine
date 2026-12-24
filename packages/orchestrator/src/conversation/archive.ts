import type { GitHubUserId } from "@usine/core/access";
import type { ConversationId } from "@usine/core/conversation";
import { Effect } from "effect";

/** Logs that an unarchive wrote nothing, because `member` has no archive of `conversation`. */
export const logUnarchiveSkipped = (conversation: ConversationId, member: GitHubUserId) =>
  Effect.logInfo("Unarchive skipped: the member has no archive of the conversation", {
    conversation,
    member,
  });
