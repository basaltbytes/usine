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

/** Ends a turn that `by` canceled before a stop cut it. */
const recoverCanceled = Effect.fn("Conversations.recoverCanceled")(function* (
  store: ConversationStore["Service"],
  notify: (conversation: Conversation) => Effect.Effect<void>,
  turn: RunningTurn,
  by: OperatorLogin,
) {
  yield* Effect.annotateCurrentSpan({ conversation: turn.conversation, turn: turn.id });
  const at = yield* DateTime.now;
  yield* cancelLeftTurn(store, turn, at, by);
  const record = yield* store.get(turn.conversation);
  if (Option.isSome(record)) yield* notify(record.value.conversation);
});

/**
 * Recovers the turns that ran when the orchestrator stopped: one that a member canceled ends, and
 * the others run again. Returns how many there were of each.
 */
export const recoverTurns = Effect.fn("Conversations.recoverTurns")(function* (
  store: ConversationStore["Service"],
  notify: (conversation: Conversation) => Effect.Effect<void>,
) {
  const counts = { cut: 0, canceled: 0 };
  for (const turn of (yield* store.open).filter(isRunning)) {
    const { canceledBy } = turn.state;
    if (canceledBy === undefined) {
      yield* recoverTurn(store, turn);
      counts.cut += 1;
    } else {
      yield* recoverCanceled(store, notify, turn, canceledBy);
      counts.canceled += 1;
    }
  }
  return counts;
});
