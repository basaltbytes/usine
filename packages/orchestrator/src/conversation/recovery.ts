import { isRunning, requeueTurn, type RunningTurn } from "@usine/core/conversation";
import { Effect } from "effect";
import type { ConversationStore } from "./store.ts";

/** Queues a turn that a stop cut, however often, to run again. */
const recoverTurn = Effect.fn("Conversations.recoverTurn")(function* (
  store: ConversationStore["Service"],
  turn: RunningTurn,
) {
  const again = requeueTurn(turn);
  const fields = { conversation: turn.conversation, turn: turn.id, cuts: again.state.cuts };
  yield* Effect.annotateCurrentSpan(fields);
  yield* store.transition(turn, again);
  yield* Effect.logInfo("A restart cut the supervisor turn; it runs again", fields);
});

/** Recovers the turns that ran when the orchestrator stopped, and returns how many there were. */
export const recoverTurns = Effect.fn("Conversations.recoverTurns")(function* (
  store: ConversationStore["Service"],
) {
  const cut = (yield* store.open).filter(isRunning);
  yield* Effect.forEach(cut, (turn) => recoverTurn(store, turn), { discard: true });
  return cut.length;
});
