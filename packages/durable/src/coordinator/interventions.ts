import type { AttemptId } from "@usine/core/attempt";
import * as AttemptChannel from "@usine/core/attempt/channel";
import { AgentFailure, type AttemptFailure } from "@usine/core/attempt/failure";
import { Effect, Option, Result } from "effect";

import type { Delegations } from "./delegation/delegation.ts";
import type { JournalError } from "./journal-error.ts";
import type { Outbox } from "./outbox.ts";

/** Operator input to one Attempt that the event-driven coordinator runs (ADR 0018). */
export interface Interventions {
  /**
   * Records the input in the transcript, has the Attempt's delegations apply it, and records the
   * first receipt. Fails with `AgentFailure` before `Started`, after the terminal envelope, or
   * while no `execute` call is attached.
   */
  readonly intervene: (
    intervention: AttemptChannel.Intervention,
  ) => Effect.Effect<void, AttemptFailure | JournalError>;
}

/** Returns the operator input of Attempt `attemptId`, which `outbox` relays and `delegations` runs. */
export const interventionsFor = (
  attemptId: AttemptId,
  outbox: Outbox,
  delegations: Delegations,
): Interventions => ({
  intervene: Effect.fn("Interventions.intervene")(function* (
    intervention: AttemptChannel.Intervention,
  ) {
    const fields = { target: intervention.target._tag, action: intervention.action._tag };
    yield* Effect.annotateCurrentSpan({ attemptId, ...fields });
    yield* delegations.intervene(intervention, {
      receive: Effect.gen(function* () {
        if (!(yield* outbox.relaying)) {
          yield* Effect.logWarning("Operator input addressed an Attempt with no live channel", {
            action: intervention.action._tag,
          });
          return yield* AgentFailure.make({ message: "This attempt has no live channel" });
        }
        return yield* outbox.inbound(intervention);
      }),
      acknowledge: (inputSequence, applied) =>
        Result.match(applied, {
          onFailure: (message) =>
            Effect.logWarning("The coordinator refused operator input", {
              ...fields,
              message,
            }).pipe(
              Effect.andThen(
                outbox.emit([
                  AttemptChannel.InterventionRejected.make({
                    inputSequence,
                    intervention,
                    message,
                  }),
                ]),
              ),
            ),
          onSuccess: (state) =>
            outbox
              .emit([
                AttemptChannel.InterventionApplied.make({ inputSequence, intervention, state }),
              ])
              .pipe(
                Effect.andThen(
                  Effect.logInfo("Operator input applied", {
                    ...fields,
                    held: state.held,
                    paused: state.paused,
                    queued: state.queued,
                    forwardedTo: Option.getOrUndefined(state.forwardedTo),
                  }),
                ),
              ),
        }),
    });
  }),
});
