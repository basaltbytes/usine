import { Schema } from "effect";

/** What the scripted agent does when the server stops. */
export const RestartPhase = Schema.Literals([
  "a model turn",
  "a foreground command",
  "a background command",
  "between turns",
]);
export type RestartPhase = typeof RestartPhase.Type;

/** What the test's agent and server do, as `plan.json` in the instance directory gives it. */
export const RestartPlan = Schema.Struct({
  phase: RestartPhase,
  /** How many times the test restarts the server. */
  restarts: Schema.Int,
});
export type RestartPlan = typeof RestartPlan.Type;

/** How the Run ended, as the server writes it to `result.json`. */
export const RestartResult = Schema.Struct({
  state: Schema.String,
  attempts: Schema.Array(Schema.Struct({ number: Schema.Int, outcome: Schema.String })),
  /** How many session starts the transcript marks as a server restart. */
  restartsMarked: Schema.Int,
});

/** A line of the agent's log: a start of its process, or a message that it read. */
export const AgentLogEntry = Schema.Union([
  Schema.Struct({ started: Schema.String, resumed: Schema.Boolean }),
  Schema.Struct({ message: Schema.String }),
]);
