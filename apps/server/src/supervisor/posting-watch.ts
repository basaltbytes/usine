import { TurnAccessError } from "@usine/orchestrator/conversation/access";
import { Deferred, Effect } from "effect";
import type { Authentication } from "../auth/authentication.ts";

/** How often a running turn checks the access that its message was posted with. */
const CHECK_INTERVAL = "30 seconds";

/**
 * Watches `posting`, the access that a turn's message was posted with. `check` fails when that
 * access is refused, and passes when the store can't answer. `whileAdmitted` runs a session and
 * checks every 30 seconds: from the first refusal, of its own checks or of `check`, it interrupts
 * the session and fails with the refusal's message.
 */
export const watchPosting = Effect.fnUntraced(function* (
  posting: ReturnType<Authentication["Service"]["postingAccess"]>,
) {
  const refusal = yield* Deferred.make<never, TurnAccessError>();
  const check = posting.pipe(
    Effect.asVoid,
    Effect.catch((error) =>
      error.code === "usine.store_failed"
        ? Effect.logWarning("Could not check the posting access of a running supervisor turn", {
            reason: error.code,
          })
        : Effect.fail(TurnAccessError.make({ message: error.message })),
    ),
    Effect.tapError((error) => Deferred.fail(refusal, error)),
  );
  const checks = Effect.sleep(CHECK_INTERVAL).pipe(Effect.andThen(check), Effect.forever);
  const whileAdmitted = <A, E, R>(session: Effect.Effect<A, E, R>) =>
    Effect.raceAllFirst([session, Deferred.await(refusal), checks]);
  return { check, whileAdmitted };
});
