import type { AccessScope } from "@usine/core/access";
import type { ConversationId } from "@usine/core/conversation";
import type { ConversationRow } from "~/lib/conversations/queries";

/** Which conversations the inbox lists. */
export type ConversationFilter = {
  /** Lists only unread conversations. */
  readonly unread: boolean;
  /** Lists only archived conversations; without it, the list leaves them out. */
  readonly archived: boolean;
  /** Lists only the conversations of this scope, or of every scope when `undefined`. */
  readonly scope: AccessScope | undefined;
};

export const noFilter: ConversationFilter = { unread: false, archived: false, scope: undefined };

/** Returns whether `filter` differs from the inbox's default list. */
export const isFiltered = ({ unread, archived, scope }: ConversationFilter): boolean =>
  unread || archived || scope !== undefined;

const sameScope = (left: AccessScope, right: AccessScope) =>
  left._tag === "Project"
    ? right._tag === "Project" && left.project === right.project
    : right._tag === "Instance";

/**
 * Returns the rows that match every condition of `filter`. The conversations of `readUnderFilter`
 * match its unread condition although they are read.
 */
export const filteredRows = (
  rows: ReadonlyArray<ConversationRow>,
  { unread, archived, scope }: ConversationFilter,
  readUnderFilter: ReadonlySet<ConversationId>,
): ReadonlyArray<ConversationRow> =>
  rows.filter(
    (row) =>
      (row.archived === true) === archived &&
      (!unread || row.unread === true || readUnderFilter.has(row.conversation.id)) &&
      (scope === undefined || sameScope(row.conversation.scope, scope)),
  );
