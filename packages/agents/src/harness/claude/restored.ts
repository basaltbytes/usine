import type { AgentSessionId, OperatorMessageId } from "@usine/core/agent/session";
import { Effect, Option, Ref, Schema } from "effect";
import {
  type ClaudeSignal,
  ClaudeResultMessage,
  ClaudeSessionState,
  decodeMessageAcknowledgement,
  decodeMessageReport,
  isTurnlessNotification,
} from "./codec.ts";

/** The restored messages that Claude had when it wrote a message, and those it may not have had. */
interface RestoredSplit extends Pick<ClaudeSignal, "unconfirmed"> {
  readonly confirmed: ReadonlyArray<OperatorMessageId>;
}

/** What an adopted Claude process showed about the restored messages. */
interface Evidence {
  /** The messages that Claude showed that it has, oldest first. */
  readonly confirmed: ReadonlyArray<OperatorMessageId>;
  /** Whether a result counted a queued turn, so that Claude has restored messages. */
  readonly countedTurn: boolean;
  /** Whether Claude reports its session state, so that it says when it is idle. */
  readonly reportsState: boolean;
}

/**
 * Returns the messages in `restored`, oldest first, that `message` shows Claude has: every one if
 * Claude is idle, or else those up to the last one that `message` reports or names, because Claude
 * reads its input in order.
 */
const confirmedBy = (
  message: Schema.Json,
  restored: ReadonlyArray<OperatorMessageId>,
): ReadonlyArray<OperatorMessageId> => {
  if (Schema.is(ClaudeSessionState)(message) && message.state === "idle") return restored;
  const ids: ReadonlyArray<OperatorMessageId> = [
    ...Option.toArray(decodeMessageReport(message)).map(({ command_uuid }) => command_uuid),
    ...Option.toArray(decodeMessageAcknowledgement(message)).flatMap(
      ({ user_message_uuids }) => user_message_uuids,
    ),
  ];
  return restored.slice(
    0,
    Math.max(0, ...restored.map((id, index) => (ids.includes(id) ? index + 1 : 0))),
  );
};

/**
 * Returns a function that takes each message of an adopted Claude process in order and splits
 * `restored`, the messages that an earlier usine process sent to it, oldest first. Claude can have
 * written its first output before it got them, so a result reads only the messages that Claude showed
 * that it has. A result that names no messages covers all of them once an earlier result counted a
 * queued turn, or if this version reports no session states and so never says that it was idle.
 */
export const restoredMessages = Effect.fnUntraced(function* (options: {
  readonly sessionId: AgentSessionId;
  readonly restored: ReadonlyArray<OperatorMessageId>;
  /** The messages that the session hasn't read. */
  readonly unread: Effect.Effect<ReadonlyArray<{ readonly id: OperatorMessageId }>>;
}) {
  const { sessionId, restored, unread } = options;
  const evidence = yield* Ref.make<Evidence>({
    confirmed: [],
    countedTurn: false,
    reportsState: false,
  });
  return Effect.fn("ClaudeRuntime.restoredMessages")(function* (message: Schema.Json) {
    yield* Effect.annotateCurrentSpan({ sessionId });
    const shown = confirmedBy(message, restored);
    const { confirmed, countedTurn, reportsState } = yield* Ref.updateAndGet(evidence, (last) => ({
      ...last,
      confirmed: shown.length > last.confirmed.length ? shown : last.confirmed,
      reportsState: last.reportsState || Schema.is(ClaudeSessionState)(message),
    }));
    const split: RestoredSplit = { confirmed, unconfirmed: restored.slice(confirmed.length) };
    if (!Schema.is(ClaudeResultMessage)(message) || isTurnlessNotification(message)) return split;
    const named = Option.isSome(decodeMessageAcknowledgement(message));
    if (!named && (countedTurn || !reportsState))
      return { confirmed: restored, unconfirmed: [] } satisfies RestoredSplit;
    const queuedTurns = message.queued_turn_count ?? 0;
    if (queuedTurns > 0) yield* Ref.update(evidence, (last) => ({ ...last, countedTurn: true }));
    const excluded = (yield* unread).filter(({ id }) => split.unconfirmed.includes(id));
    if (excluded.length > 0)
      yield* Effect.logInfo(
        "Claude may have written this result before it got the restored messages; the result reads none of them",
        {
          sessionId,
          receipt: named ? "names" : "count",
          excluded: excluded.length,
          queuedTurns,
        },
      );
    return split;
  });
});
