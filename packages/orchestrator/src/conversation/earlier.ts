import {
  bodyText,
  isAttachedMessage,
  type MemberMessage,
  type SupervisorMessage,
  type Turn,
} from "@usine/core/conversation";
import { Array as Arr, Effect, Option } from "effect";
import { fenced, jsonText } from "./context.ts";
import type { ConversationRecord } from "./model.ts";

/** The most characters of earlier messages that the first prompt of a new session carries. */
export const EARLIER_LIMIT = 100_000;

type Exchanged = MemberMessage | SupervisorMessage;

/**
 * Returns the member messages of the turns before `turn`, oldest first, each followed by its
 * turn's answer. The outcomes that usine posts are left out.
 */
export const earlierMessages = (
  { messages, turns }: Pick<ConversationRecord, "messages" | "turns">,
  turn: Turn,
): ReadonlyArray<Exchanged> =>
  turns
    .filter(({ message }) => message < turn.message)
    .sort((left, right) => left.message - right.message)
    .flatMap(({ id }) =>
      messages.filter(
        (message): message is Exchanged => message.turn === id && message.role !== "usine",
      ),
    );

const messageLine = Effect.fn("Conversations.earlierLine")(function* (message: Exchanged) {
  const { body } = message;
  const said = isAttachedMessage(body)
    ? { text: body.text, attachments: body.attachments.map(({ name }) => name) }
    : { text: yield* bodyText(body) };
  const line = yield* jsonText(
    message.role === "member"
      ? { role: "member", author: message.author, ...said }
      : { role: "supervisor", ...said },
  );
  return fenced(line);
});

/** The earlier part of a conversation, as a new session's first prompt starts with it. */
export interface EarlierPart {
  readonly text: string;
  /** How many messages `text` holds. */
  readonly sent: number;
  /** How many older messages `text` leaves out. */
  readonly leftOut: number;
}

/**
 * Returns `messages`, oldest first, as the text that a new session's first prompt starts with, or
 * `None` without messages. Each message is one JSON line. The newest lines that together fit
 * `EARLIER_LIMIT` are kept whole, and the text says how many older messages it leaves out.
 */
export const earlierPart = Effect.fn("Conversations.earlierPart")(function* (
  messages: ReadonlyArray<Exchanged>,
) {
  if (messages.length === 0) return Option.none<EarlierPart>();
  const lines: Array<string> = [];
  let size = 0;
  for (const message of Arr.reverse(messages)) {
    const line = yield* messageLine(message);
    size += line.length + 1;
    if (size > EARLIER_LIMIT) break;
    lines.unshift(line);
  }
  const leftOut = messages.length - lines.length;
  yield* Effect.annotateCurrentSpan({ sent: lines.length, leftOut });
  const text = [
    "This is an earlier part of the same conversation. Tool results from earlier turns aren't included.",
    "Each line of the usine-earlier-messages block is one message as JSON, oldest first: a member's message with its author and the names of its attachments, or your answer.",
    ...(leftOut === 0
      ? []
      : [
          `${leftOut} older ${leftOut === 1 ? "message was" : "messages were"} left out to fit the context.`,
        ]),
    "<usine-earlier-messages>",
    ...lines,
    "</usine-earlier-messages>",
  ].join("\n");
  return Option.some<EarlierPart>({ text, sent: lines.length, leftOut });
});
