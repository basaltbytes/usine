import type { OperatorMessageId } from "@usine/core/agent/session";
import { Data, Option } from "effect";

/**
 * Where the session read the messages that a receipt acknowledges: `now` at the receipt, a
 * tool-call count that the harness captured at the read, or `turn` when the receipt ends a turn.
 * At `turn`, a message that started the turn was read at its start, and any other message where
 * the turn folded it in: at the first tool result after the message was queued, or at the turn's
 * end if no tool call finished since. `restored` acknowledges a past read without attributing the
 * current turn's answer to it.
 */
export type ReadPoint = "now" | "turn" | "restored" | number;

/** A native record of one input, such as a Codex user-message item, and the turn that holds it. */
interface NativeItem {
  readonly id: string;
  readonly turn: string;
}

/**
 * What one harness signal says about the operator messages that its session read. Each adapter
 * decodes its harness's signals into receipts; `match` alone decides which messages they name.
 */
export type Receipt = Data.TaggedEnum<{
  /**
   * The harness names the messages that it read. `opensTurn` marks the first frame of a turn,
   * which names every message that started the turn.
   */
  ById: {
    readonly ids: ReadonlyArray<OperatorMessageId>;
    readonly at: ReadPoint;
    readonly opensTurn: boolean;
  };
  /**
   * The harness recorded an input with `text`. The record acknowledges the oldest of the session's
   * own inputs with that text, or else the oldest operator message with that text that this
   * process sent. At `restored`, that message can be any unread one, because an earlier process may
   * have sent it. `item` names the native record, which acknowledges once.
   */
  ByText: {
    readonly text: string;
    readonly at: ReadPoint;
    readonly item: Option.Option<NativeItem>;
  };
  /**
   * At the end of a turn, the harness read every message that it was sent except the last `unread`.
   * `sent` lists the IDs of the messages sent before the harness counted; the receipt says nothing
   * about a later message.
   */
  ByCount: { readonly unread: number; readonly sent: ReadonlyArray<string> };
  /**
   * The last `turns` messages in `sent` that the harness hasn't read each start a turn after this
   * receipt, and it queued any further turns for input that the inbox doesn't list. `sent` lists the
   * IDs of the messages sent before the harness counted.
   */
  TurnsQueued: { readonly turns: number; readonly sent: ReadonlyArray<string> };
  /** A turn started, so the harness no longer queues it. */
  TurnOpened: {};
  /** The harness queues the messages, so each can start a turn. */
  Queued: { readonly ids: ReadonlyArray<string> };
  /**
   * The messages start no later turn, because a turn took them. This doesn't say where the session
   * read them.
   */
  Spent: { readonly ids: ReadonlyArray<string> };
  /**
   * The harness finished with the messages, so they start no later turn. The harness can report
   * this after the result of the turn that read a message, so for a message that the inbox doesn't
   * list, it ends a queued turn only if the harness reported the message queued.
   */
  Completed: { readonly ids: ReadonlyArray<string> };
  /** The harness dropped the messages before a turn read them. */
  Cancelled: { readonly ids: ReadonlyArray<string> };
  /**
   * The native records of `turn`, from before the session saved the records it counted. They
   * acknowledge nothing, because each may record an earlier message with the same text.
   */
  Seen: { readonly turn: string; readonly items: ReadonlyArray<string> };
}>;
export const Receipt = Data.taggedEnum<Receipt>();

/**
 * How this process delivered an unread operator message to the native session: `unsent` when
 * restored from the journal without this process sending it, `sent` when sent to the active or
 * starting turn, and `after-turn` when the harness holds it until the running turn ends.
 */
type MessageDelivery = "unsent" | "sent" | "after-turn";

/** An operator message that the session hasn't read. */
export interface Unread {
  readonly id: OperatorMessageId;
  readonly message: string;
  /** Whether this process sent the message to the active turn, holds it for the next, or neither. */
  readonly delivery: MessageDelivery;
  /** The session's count of finished tool calls when the message was queued. */
  readonly queuedAfter: number;
  /** The tool-call count where the message starts a turn of its own, if it does. */
  readonly turnStart: Option.Option<number>;
  /** Whether the harness reported that the message starts no later turn; see `Receipt.Spent`. */
  readonly spent: boolean;
}

/** The operator messages that the session hasn't read, and the native records it counted. */
export interface Inbox<A extends Unread> {
  /** Oldest first. */
  readonly unread: ReadonlyArray<A>;
  /**
   * The texts of the inputs that this process sent on the session's own behalf to the active turn,
   * such as its task or a continuation message, that the harness hasn't recorded, oldest first.
   */
  readonly own: ReadonlyArray<string>;
  /**
   * The texts of the session's own inputs that the harness accepted with `after-turn`, held until
   * `turnEnded` starts the next turn, oldest first. A receipt of the ending turn never matches them.
   */
  readonly nextOwn: ReadonlyArray<string>;
  /** The native items that the session already counted, which acknowledge nothing again. */
  readonly counted: ReadonlyArray<string>;
  /**
   * How many turns the harness queues for input that `unread` doesn't list: the session's own input
   * that goes on with the task, or input that an earlier usine process sent.
   */
  readonly otherTurns: number;
  /**
   * What the harness last said about each message, by ID: it queues the message, or the message is
   * over, because a turn took it or the harness dropped it. A later report of a message that is over
   * doesn't lower `otherTurns`, which counts the turns of other messages.
   */
  readonly reported: ReadonlyMap<string, "queued" | "over">;
  /** The turn whose items `saved` lists. */
  readonly turn: Option.Option<string>;
  /** The items of `turn` that `ChildSessionJournal.received` saved. */
  readonly saved: ReadonlyArray<string>;
}

/** The native records of input that a restored session counted; see `Inbox`. */
export interface RestoredItems {
  readonly counted: ReadonlyArray<string>;
  readonly turn: Option.Option<string>;
  readonly saved: ReadonlyArray<string>;
}

/** What a receipt changed. */
export interface Matched<A extends Unread> {
  readonly inbox: Inbox<A>;
  /** The messages that the receipt acknowledges, oldest first, with where the session read each. */
  readonly read: ReadonlyArray<{ readonly message: A; readonly at: ReadPoint }>;
  /** The items of the inbox's turn to save before the reads are reported, if the receipt counted new ones. */
  readonly save: Option.Option<ReadonlyArray<string>>;
  /** The native item that the receipt repeats. */
  readonly repeated: Option.Option<NativeItem>;
  /**
   * The session's own input that the receipt recorded instead of an operator message, with the
   * native item that records it if the receipt names one.
   */
  readonly own: Option.Option<{ readonly item: Option.Option<NativeItem> }>;
  /** The messages that now start a turn of their own. */
  readonly turnsQueued: number;
  /** The messages that no longer start a turn of their own, because another message opened it. */
  readonly folded: number;
  /** The messages that the harness dropped, which left the inbox unread. */
  readonly cancelled: ReadonlyArray<A>;
}

/** Where a message that a turn-ending receipt acknowledges was read. */
const atTurnEnd = (message: Unread): ReadPoint =>
  Option.getOrElse(message.turnStart, (): ReadPoint => "turn");

/** Returns the unread messages that this process sent to the active turn and that `sent` lists. */
const sentBefore = <A extends Unread>(
  inbox: Inbox<A>,
  sent: ReadonlyArray<string>,
): ReadonlyArray<A> =>
  inbox.unread.filter(({ id, delivery }) => delivery === "sent" && sent.includes(id));

/**
 * Returns the messages that can still start a turn: the harness has them, and hasn't reported that
 * a turn read or took them.
 */
export const pendingTurns = <A extends Unread>({ unread }: Inbox<A>): ReadonlyArray<A> =>
  unread.filter(({ delivery, spent }) => delivery !== "unsent" && !spent);

/** Sets whether the messages `ids` start no later turn. */
const markSpent = <A extends Unread>(
  inbox: Inbox<A>,
  ids: ReadonlyArray<string>,
  spent: boolean,
): Inbox<A> => ({
  ...inbox,
  unread: inbox.unread.map((message) =>
    ids.includes(message.id) ? { ...message, spent } : message,
  ),
});

/** Records that the harness is done with the messages `ids`, so that no later report counts them. */
const over = <A extends Unread>(inbox: Inbox<A>, ids: ReadonlyArray<string>): Inbox<A> => ({
  ...inbox,
  reported: new Map([...inbox.reported, ...ids.map((id) => [id, "over"] as const)]),
});

/**
 * Ends the messages `ids`, and counts one queued turn less for each of them that the inbox doesn't
 * list and that `ends` selects by what the harness last said about it.
 */
const endOtherTurns = <A extends Unread>(
  inbox: Inbox<A>,
  ids: ReadonlyArray<string>,
  ends: (last: "queued" | "over" | undefined) => boolean,
): Inbox<A> => ({
  ...over(inbox, ids),
  otherTurns: Math.max(
    0,
    inbox.otherTurns -
      ids.filter(
        (id) => !inbox.unread.some((message) => message.id === id) && ends(inbox.reported.get(id)),
      ).length,
  ),
});

/** Counts `item` in the inbox, which saves it with the other items of its turn. */
const count = <A extends Unread>(inbox: Inbox<A>, { id, turn }: NativeItem): Inbox<A> => ({
  ...inbox,
  counted: [...inbox.counted, id],
  turn: Option.some(turn),
  saved: Option.contains(inbox.turn, turn)
    ? inbox.saved.includes(id)
      ? inbox.saved
      : [...inbox.saved, id]
    : [id],
});

/** Reports `read` and removes it from the inbox. */
const acknowledged = <A extends Unread>(
  inbox: Inbox<A>,
  read: ReadonlyArray<{ readonly message: A; readonly at: ReadPoint }>,
  changes: Partial<Omit<Matched<A>, "inbox" | "read">> = {},
): Matched<A> => ({
  inbox: {
    ...over(
      inbox,
      read.map(({ message }) => message.id),
    ),
    unread: inbox.unread.filter((message) => !read.some((entry) => entry.message === message)),
  },
  read,
  save: Option.none(),
  repeated: Option.none(),
  own: Option.none(),
  turnsQueued: 0,
  folded: 0,
  cancelled: [],
  ...changes,
});

/**
 * Ends the active turn in `inbox`: drops unrecorded active-turn own inputs, activates own inputs
 * and operator messages held with `after-turn` for the next turn, and reports the counts.
 */
export const advanceTurn = <A extends Unread>(inbox: Inbox<A>) => {
  const dropped = inbox.own.length;
  const kept = inbox.nextOwn.length;
  const promoted = inbox.unread.filter(({ delivery }) => delivery === "after-turn").length;
  return {
    inbox: {
      ...inbox,
      own: inbox.nextOwn,
      nextOwn: [],
      unread: inbox.unread.map((queued) =>
        queued.delivery === "after-turn" ? { ...queued, delivery: "sent" as const } : queued,
      ),
    },
    dropped,
    kept,
    promoted,
  };
};

/** Resets process-bound inbox state after a native process restarts and reports the counts. */
export const resetProcess = <A extends Unread>(inbox: Inbox<A>) => {
  const droppedOwn = inbox.own.length;
  const droppedNextOwn = inbox.nextOwn.length;
  const reset = inbox.unread.filter(({ delivery }) => delivery !== "unsent").length;
  return {
    inbox: {
      ...inbox,
      unread: inbox.unread.map((queued) => ({
        ...queued,
        delivery: "unsent" as const,
        turnStart: Option.none(),
        spent: false,
      })),
      own: [],
      nextOwn: [],
      otherTurns: 0,
      reported: new Map(),
    },
    droppedOwn,
    droppedNextOwn,
    reset,
  };
};

/**
 * Applies `receipt` to `inbox`: the messages that it acknowledges leave the inbox, oldest first.
 * `calls` is the session's current count of started tool calls.
 */
export const match = <A extends Unread>(
  inbox: Inbox<A>,
  receipt: Receipt,
  calls: number,
): Matched<A> =>
  Receipt.$match(receipt, {
    ById: ({ ids, at, opensTurn }) => {
      const read = inbox.unread
        .filter(({ id }) => ids.includes(id))
        .map((message) => ({ message, at: at === "turn" ? atTurnEnd(message) : at }));
      const named = over(inbox, ids);
      if (!opensTurn) return acknowledged(named, read);
      const later = inbox.unread.filter(
        ({ id, turnStart }) => Option.isSome(turnStart) && !ids.includes(id),
      );
      return acknowledged(
        {
          ...named,
          unread: inbox.unread.map((message) =>
            later.includes(message) ? { ...message, turnStart: Option.none() } : message,
          ),
        },
        read,
        { folded: later.length },
      );
    },
    ByText: ({ text, at, item }) => {
      if (Option.isSome(item) && inbox.counted.includes(item.value.id))
        return acknowledged(inbox, [], { repeated: item });
      const counted = Option.match(item, {
        onNone: () => inbox,
        onSome: (found) => count(inbox, found),
      });
      const save = Option.map(item, () => counted.saved);
      const own = counted.own.indexOf(text);
      if (own >= 0)
        return acknowledged(
          { ...counted, own: counted.own.filter((_, index) => index !== own) },
          [],
          { save, own: Option.some({ item }) },
        );
      const message = counted.unread.find(
        (candidate) =>
          (at === "restored" || candidate.delivery === "sent") && candidate.message === text,
      );
      return acknowledged(counted, message === undefined ? [] : [{ message, at }], { save });
    },
    ByCount: ({ unread, sent }) => {
      const counted = sentBefore(inbox, sent);
      return acknowledged(
        inbox,
        counted
          .slice(0, Math.max(0, counted.length - unread))
          .map((message) => ({ message, at: atTurnEnd(message) })),
      );
    },
    TurnsQueued: ({ turns, sent }) => {
      const queued = turns > 0 ? sentBefore(inbox, sent).slice(-turns) : [];
      return acknowledged(
        {
          ...inbox,
          otherTurns: turns - queued.length,
          unread: inbox.unread.map((message) =>
            queued.includes(message)
              ? { ...message, turnStart: Option.some(calls), spent: false }
              : message,
          ),
        },
        [],
        { turnsQueued: queued.length },
      );
    },
    TurnOpened: () => acknowledged({ ...inbox, otherTurns: 0 }, []),
    Queued: ({ ids }) =>
      acknowledged(
        {
          ...markSpent(inbox, ids, false),
          reported: new Map([...inbox.reported, ...ids.map((id) => [id, "queued"] as const)]),
        },
        [],
      ),
    Spent: ({ ids }) =>
      acknowledged(
        markSpent(
          endOtherTurns(inbox, ids, (last) => last !== "over"),
          ids,
          true,
        ),
        [],
      ),
    Completed: ({ ids }) =>
      acknowledged(
        markSpent(
          endOtherTurns(inbox, ids, (last) => last === "queued"),
          ids,
          true,
        ),
        [],
      ),
    Cancelled: ({ ids }) =>
      acknowledged(
        {
          ...endOtherTurns(inbox, ids, (last) => last !== "over"),
          unread: inbox.unread.filter(({ id }) => !ids.includes(id)),
        },
        [],
        { cancelled: inbox.unread.filter(({ id }) => ids.includes(id)) },
      ),
    Seen: ({ turn, items }) =>
      acknowledged(
        {
          ...inbox,
          counted: [...inbox.counted, ...items.filter((id) => !inbox.counted.includes(id))],
          turn: Option.some(turn),
          saved: items,
        },
        [],
        { save: Option.some(items) },
      ),
  });
