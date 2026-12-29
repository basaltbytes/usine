import type { HostTool, HostToolSet } from "@usine/agents/supervisor";
import { TurnAccessError } from "@usine/orchestrator/conversation/access";
import { Deferred, Effect } from "effect";
import type { CredentialRefusal, PostingAccess } from "../auth/authentication.ts";

/** How often a running turn checks the access that its message was posted with. */
const CHECK_INTERVAL = "30 seconds";

/**
 * Watches `posting`, the access that a turn's message was posted with. The first refusal, from
 * the watch's own checks or passed to `report`, is final. A store failure isn't a refusal.
 *
 * `guard` checks before each call of `tools`, before the call decodes its input. `whileAdmitted`
 * runs a session, checks every 30 seconds and once more before it returns the answer, and on a
 * refusal interrupts the session and fails with the refusal's message.
 */
export const watchPosting = Effect.fnUntraced(function* (
  posting: Effect.Effect<PostingAccess, CredentialRefusal>,
) {
  const refusal = yield* Deferred.make<never, TurnAccessError>();
  const report = (error: CredentialRefusal) =>
    error.code === "usine.store_failed"
      ? Effect.logWarning("Could not check the posting access of a running supervisor turn", {
          reason: error.code,
        })
      : Effect.asVoid(Deferred.fail(refusal, TurnAccessError.make({ message: error.message })));
  const check = posting.pipe(
    Effect.catch(report),
    Effect.andThen(Deferred.isDone(refusal)),
    Effect.flatMap((refused) => (refused ? Deferred.await(refusal) : Effect.void)),
  );
  const guarded = (tool: HostTool): HostTool => ({
    ...tool,
    call: (...call) =>
      check.pipe(
        Effect.matchEffect({
          onFailure: ({ message }) => Effect.succeed({ isError: true, text: message }),
          onSuccess: () => tool.call(...call),
        }),
      ),
  });
  const guard = ({ tools }: HostToolSet): HostToolSet => ({ tools: tools.map(guarded) });
  const checks = Effect.sleep(CHECK_INTERVAL).pipe(Effect.andThen(check), Effect.forever);
  // The race starts its effects in order: the refusal has a listener before the session runs.
  const whileAdmitted = <A, E, R>(session: Effect.Effect<A, E, R>) =>
    Effect.raceAllFirst([Deferred.await(refusal), checks, Effect.tap(session, () => check)]);
  return { report, guard, whileAdmitted };
});
