import {
  type RunningTurn,
  type SessionRestart,
  restartTurn,
  signInTurn,
} from "@usine/core/conversation";
import { Effect, Option, Ref } from "effect";
import type { TurnPlacement } from "./places.ts";
import type { ConversationStore } from "./store.ts";

/**
 * The record of the turn `started`, which changes while it runs at `place`. `current` changes before
 * the store does, so a cancel or a failure during the write still ends the turn with the record. The
 * change notice of the session's first event, which is stored after the confirmed record, announces
 * the changes.
 */
export const turnRecord = Effect.fnUntraced(function* (
  store: ConversationStore["Service"],
  started: RunningTurn,
  place: Pick<TurnPlacement, "signIn">,
) {
  const latest = yield* Ref.make(started);
  const amend = (change: (turn: RunningTurn) => RunningTurn) =>
    Ref.updateAndGet(latest, change).pipe(
      Effect.flatMap((turn) => store.transition(started, turn)),
    );
  return {
    current: Ref.get(latest),
    restart: (restarted: SessionRestart) => amend((turn) => restartTurn(turn, restarted)),
    /** Records the sign-in that the turn runs with, once its seat is open. */
    signIn: Effect.gen(function* () {
      const signIn = yield* place.signIn;
      if (Option.isNone(signIn)) {
        if (Option.exists(started.ranOn, ({ place }) => place === "computer"))
          yield* Effect.logInfo("Recording no sign-in: the computer's last report has none", {
            conversation: started.conversation,
            turn: started.id,
          });
        return;
      }
      yield* amend((turn) => signInTurn(turn, signIn.value)).pipe(
        // The write that ends the turn stores the record again.
        Effect.catch((error) =>
          Effect.logWarning("The turn's sign-in could not be recorded yet", {
            conversation: started.conversation,
            turn: started.id,
            error: error._tag,
          }),
        ),
      );
    }),
  };
});
export type TurnRecord = Effect.Success<ReturnType<typeof turnRecord>>;
