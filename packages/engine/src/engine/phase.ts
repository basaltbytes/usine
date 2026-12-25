import type * as AttemptChannel from "@usine/core/attempt/channel";
import { Array as Arr, Option } from "effect";

/**
 * What an admitted Attempt does now. `preparing` lasts from admission until its agent starts,
 * `reattaching` until this process has the checkout of an Attempt that an earlier one started,
 * and `finishing` from the agent's last message until the outcome and its labels are recorded.
 */
export type AttemptPhase = "preparing" | "reattaching" | "running" | "finishing";

/** Whether a restart waits for `phase` to end, because interrupting it loses work. */
export const isShort = (phase: AttemptPhase): boolean => phase !== "running";

/** Returns the phase that an Attempt enters with `envelope`, or `None` if it stays in its phase. */
export const phaseAfter = (envelope: AttemptChannel.Envelope): Option.Option<AttemptPhase> => {
  if (envelope._tag === "InboundEnvelope") return Option.none();
  switch (envelope.payload._tag) {
    case "Started":
      return Option.some("running");
    case "Final":
    case "Failed":
    case "Interrupted":
      return Option.some("finishing");
    default:
      return Option.none();
  }
};

/**
 * Returns the phase that a reattached Attempt goes on in: `finishing` when its agent's last message
 * is among `envelopes`, the newest of its transcript, because no second one marks that phase.
 */
export const phaseAfterReattach = (
  envelopes: ReadonlyArray<AttemptChannel.Envelope>,
): AttemptPhase =>
  Option.getOrElse(
    Arr.findLast(envelopes, (envelope) => phaseAfter(envelope)),
    () => "running",
  );
