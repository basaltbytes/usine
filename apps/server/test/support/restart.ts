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
  /** How many credential requests of each later start GitHub doesn't answer. */
  tokenFailures: Schema.Int,
  /** Whether the Worker runs the Attempt in a container of a Docker stand-in. */
  docker: Schema.Boolean,
  /** How many times the Docker stand-in fails to list the containers that a restart left. */
  cleanupFailures: Schema.Int,
});
export type RestartPlan = typeof RestartPlan.Type;

/** How the Run ended, as the server writes it to `result.json`. */
export const RestartResult = Schema.Struct({
  state: Schema.String,
  attempts: Schema.Array(Schema.Struct({ number: Schema.Int, outcome: Schema.String })),
  /** How many session starts the transcript marks as a server restart. */
  restartsMarked: Schema.Int,
  /** The errors that the Run showed while the last start reattached its Attempt, in order. */
  reconnectErrors: Schema.Array(Schema.String),
  /** Whether the Run still showed an error once its session had started again. */
  reconnectingOnceResumed: Schema.Boolean,
});

/** A line of the agent's log: a start of its process, or a message that it read. */
export const AgentLogEntry = Schema.Union([
  Schema.Struct({ started: Schema.String, resumed: Schema.Boolean }),
  Schema.Struct({ message: Schema.String }),
]);
