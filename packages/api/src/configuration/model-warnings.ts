import { Message } from "@usine/core/message";
import { Effect, Schema } from "effect";

/**
 * Why no connected Worker can run an Agent's sessions: one message for its model and one for its
 * decision model, each when no Worker that listed the harness's models offers it. Empty when a Worker
 * offers them, when no Worker listed the harness's models, or for a caller who can't see the Workers.
 */
export const AgentModelWarnings = Schema.Array(Message).pipe(
  Schema.withConstructorDefault(Effect.succeed([])),
);
