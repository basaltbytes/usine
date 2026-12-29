import {
  cancelTurn,
  type Conversation,
  type ConversationId,
  isRunning,
  requeueTurn,
  type RunningTurn,
} from "@usine/core/conversation";
import type { OperatorLogin } from "@usine/core/operator";
import { DateTime, Deferred, Effect, Option } from "effect";
import type { ConversationStore } from "./store.ts";
import { storedUsage } from "./usage.ts";
import type { Active } from "./workers.ts";

/**
 * Stores that `by` canceled the turn of `active`, and then stops its run. A stop of the
 * orchestrator at any moment after that leaves the turn canceled. Changes nothing when the run
 * already ended the turn.
 */
export const cancelRun = Effect.fn("Conversations.cancelRun")(function* (
  store: ConversationStore["Service"],
  conversation: ConversationId,
  active: Active,
  by: OperatorLogin,
) {
  const fields = { conversation, turn: active.turn, by };
  yield* Effect.annotateCurrentSpan(fields);
  yield* store.cancel({ conversation, id: active.turn }, by).pipe(
    Effect.tap(({ state }) => Deferred.succeed(active.cancel, state.canceledBy ?? by)),
    Effect.andThen(Effect.logInfo("Stopping a supervisor turn that a member canceled", fields)),
    Effect.catchTag("TurnConflict", () =>
      Effect.logInfo("The supervisor turn ended before its cancellation", fields),
    ),
    // The run must stop once the store says that it does.
    Effect.uninterruptible,
  );
});

/**
 * Ends as canceled a turn that is stored as running but that no worker runs, because the handover
 * cut it or its worker failed. The next start then doesn't run it again. Returns `None` when the
 * stored turn changed first.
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
  const canceled = cancelTurn(turn, at, turn.state.canceledBy ?? by, usage);
  return yield* store.transition(turn, canceled).pipe(
    Effect.tap(
      Effect.logInfo("Canceled a supervisor turn that no worker runs", {
        ...fields,
        by: canceled.state.by,
      }),
    ),
    Effect.as(Option.some(canceled)),
    Effect.catchTag("TurnConflict", () =>
      Effect.logInfo("The supervisor turn changed before its cancellation", fields).pipe(
        Effect.as(Option.none<typeof canceled>()),
      ),
    ),
  );
});

/** Queues `turn` to run again, however often it was cut. */
const requeueLeft = Effect.fn("Conversations.requeueLeft")(function* (
  store: ConversationStore["Service"],
  turn: RunningTurn,
) {
  const again = requeueTurn(turn);
  const fields = { conversation: turn.conversation, turn: turn.id, cuts: again.state.cuts };
  yield* Effect.annotateCurrentSpan(fields);
  yield* store.transition(turn, again).pipe(
    Effect.andThen(
      Effect.logInfo("No worker ran the supervisor turn to its end; it runs again", fields),
    ),
    Effect.catchTag("TurnConflict", () =>
      Effect.logInfo("The supervisor turn changed before its recovery", fields),
    ),
  );
});

/**
 * Recovers a turn that is stored as running but that no worker runs, because a stop cut it or the
 * store refused its end: one that a member canceled ends, and any other is queued to run again.
 * Returns the turn that it ended. Changes nothing when the stored turn changed first.
 */
export const recoverTurn = Effect.fn("Conversations.recoverTurn")(function* (
  store: ConversationStore["Service"],
  notify: (conversation: Conversation) => Effect.Effect<void>,
  turn: RunningTurn,
) {
  yield* Effect.annotateCurrentSpan({ conversation: turn.conversation, turn: turn.id });
  const { canceledBy } = turn.state;
  const at = yield* DateTime.now;
  const ended =
    canceledBy === undefined
      ? yield* Effect.as(requeueLeft(store, turn), Option.none())
      : yield* cancelLeftTurn(store, turn, at, canceledBy);
  const record = yield* store.get(turn.conversation);
  if (Option.isSome(record)) yield* notify(record.value.conversation);
  return ended;
});

/**
 * Recovers the turns that ran when the orchestrator stopped. Returns how many run again and how
 * many ended as canceled.
 */
export const recoverTurns = Effect.fn("Conversations.recoverTurns")(function* (
  store: ConversationStore["Service"],
  notify: (conversation: Conversation) => Effect.Effect<void>,
) {
  const counts = { cut: 0, canceled: 0 };
  for (const turn of (yield* store.open).filter(isRunning)) {
    yield* recoverTurn(store, notify, turn);
    counts[turn.state.canceledBy === undefined ? "cut" : "canceled"] += 1;
  }
  return counts;
});
