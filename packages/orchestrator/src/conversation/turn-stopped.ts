import { SessionTokensUpdated } from "@usine/core/agent/session";
import { TurnFailure } from "@usine/core/conversation";
import { type Brand, Schema } from "effect";

/** Why a running turn ended without an answer, with the usage it reported. */
export class TurnStopped extends Schema.TaggedError<
  TurnStopped,
  Brand.Brand<"@usine/orchestrator/conversation/turn-stopped/TurnStopped">
>("@usine/orchestrator/TurnStopped")("TurnStopped", {
  failure: TurnFailure,
  usage: Schema.Option(SessionTokensUpdated),
}) {}
