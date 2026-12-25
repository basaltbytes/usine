import {
  failTurn,
  Interrupted,
  isRunning,
  requeueTurn,
  type RunningTurn,
} from "@usine/core/conversation";
import { Clock, DateTime, Effect, Option } from "effect";
import type { ConversationStore } from "./store.ts";
import { storedUsage } from "./usage.ts";

/** Queues a turn that a stop cut to run again, or fails it when stops cut it too often. */
const recoverTurn = Effect.fn("Conversations.recoverTurn")(function* (
  store: ConversationStore["Service"],
  turn: RunningTurn,
) {
  const fields = { conversation: turn.conversation, turn: turn.id, cuts: turn.state.cuts ?? 0 };
  yield* Effect.annotateCurrentSpan(fields);
  const again = requeueTurn(turn);
  if (Option.isSome(again)) {
    yield* store.transition(turn, again.value);
    yield* Effect.logInfo("A restart cut the supervisor turn; it runs again", fields);
    return;
  }
  const usage = yield* storedUsage(store, turn);
  const millis = yield* Clock.currentTimeMillis;
  const at = DateTime.makeUnsafe(millis);
  yield* store.transition(turn, failTurn(turn, at, Interrupted.make({}), usage));
  yield* Effect.logWarning("Restarts cut the supervisor turn too often; it failed", fields);
});

/** Recovers the turns that ran when the orchestrator stopped, and returns how many there were. */
export const recoverTurns = Effect.fn("Conversations.recoverTurns")(function* (
  store: ConversationStore["Service"],
) {
  const cut = (yield* store.open).filter(isRunning);
  yield* Effect.forEach(cut, (turn) => recoverTurn(store, turn), { discard: true });
  return cut.length;
});
