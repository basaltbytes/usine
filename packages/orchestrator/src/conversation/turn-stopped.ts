import { SessionTokensUpdated } from "@usine/core/agent/session";
import { MessageBody, TurnError, TurnFailure } from "@usine/core/conversation";
import { type Brand, Schema } from "effect";

/** Why a running turn ended without an answer, with the usage it reported. */
export class TurnStopped extends Schema.TaggedError<
  TurnStopped,
  Brand.Brand<"@usine/orchestrator/conversation/turn-stopped/TurnStopped">
>("@usine/orchestrator/TurnStopped")("TurnStopped", {
  failure: TurnFailure,
  usage: Schema.Option(SessionTokensUpdated),
}) {}

/**
 * Why a turn failed whose session gave `answer`, but whose conversation couldn't be saved because of
 * `reason`. An empty answer isn't shown, so its failure doesn't refer to one.
 */
export const answerUnsaved = (
  answer: { readonly message: string; readonly usage: TurnStopped["usage"] },
  reason: string,
) =>
  TurnStopped.make({
    failure: TurnError.make({
      message: Schema.is(MessageBody)(answer.message)
        ? `The answer above is complete, but usine couldn't save the conversation, so the supervisor won't remember this turn. ${reason}`
        : reason,
    }),
    usage: answer.usage,
  });
