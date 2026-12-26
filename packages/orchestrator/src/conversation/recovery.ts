import { cancelTurn, isRunning, requeueTurn, type RunningTurn } from "@usine/core/conversation";
import type { OperatorLogin } from "@usine/core/operator";
import { type DateTime, Effect, Option } from "effect";
import type { ConversationStore } from "./store.ts";
import { storedUsage } from "./usage.ts";

/**
 * Cancels a turn that is stored as running but that no worker runs, because the handover cut it or
 * its worker failed. The next start then doesn't run it again. Returns `None` when the stored turn
 * changed first.
 */
export const cancelLeftTurn = Effect.fn("Conversations.cancelLeftTurn")(function* (
  store: ConversationStore["Service"],
  turn: RunningTurn,
  at: DateTime.Utc,
  by: OperatorLogin,
) {
  const fields = { conversation: turn.conversation, turn: turn.id };
  yield* Effect.annotateCurrentSpan(fields);
  const usage = yield* storedUsage(store, turn);
  const canceled = cancelTurn(turn, at, by, usage);
  return yield* store.transition(turn, canceled).pipe(
    Effect.tap(Effect.logInfo("Canceled a supervisor turn that no worker runs", { ...fields, by })),
    Effect.as(Option.some(canceled)),
    Effect.catchTag("TurnConflict", () =>
      Effect.logInfo("The supervisor turn changed before its cancellation", fields).pipe(
        Effect.as(Option.none<typeof canceled>()),
      ),
    ),
  );
});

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
