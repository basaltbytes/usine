import { SessionTokensUpdated } from "@usine/core/agent/session";
import { type Turn, TurnError, TurnFailure } from "@usine/core/conversation";
import { type Brand, type Cause, Effect, Option, Schema } from "effect";
import { causeFields } from "./cause-fields.ts";

/** Why a running turn ended without an answer, with the usage it reported. */
export class TurnStopped extends Schema.TaggedError<
  TurnStopped,
  Brand.Brand<"@usine/orchestrator/conversation/turn-stopped/TurnStopped">
>("@usine/orchestrator/TurnStopped")("TurnStopped", {
  failure: TurnFailure,
  usage: Schema.Option(SessionTokensUpdated),
}) {}

/** The failure that a member reads for a turn whose run died. */
const died = "The supervisor stopped on an unexpected error. The orchestrator log has the cause.";

/** Logs the `cause` that the run of `turn` died with, and fails with what its member reads. */
export const stoppedByDefect = (turn: Turn, cause: Cause.Cause<never>) => {
  const { error, ...fields } = causeFields(cause);
  return Effect.logError("Supervisor turn died", {
    conversation: turn.conversation,
    turn: turn.id,
    defect: error,
    ...fields,
  }).pipe(
    Effect.andThen(
      Effect.fail(
        TurnStopped.make({ failure: TurnError.make({ message: died }), usage: Option.none() }),
      ),
    ),
  );
};
