import type { OperatorMessageId } from "@usine/core/agent/session";
import type { Cause, Effect, Option, Queue, Ref, Result, Schema, Scope } from "effect";
import type { AgentResultError, SessionOperationError } from "../../runtime.ts";
import type { LoginCheck } from "./codec.ts";
import type { AsyncInput, ClaudeOutput, ClaudeQuery } from "./sdk.ts";

/** One Claude Code launch for a child. */
export interface ClaudeLaunch {
  readonly input: AsyncInput;
  readonly query: ClaudeQuery;
  /** The messages read by the login check, in order; later messages are in `output`. */
  readonly read: ReadonlyArray<ClaudeOutput>;
  readonly output: Queue.Dequeue<ClaudeOutput, SessionOperationError | Cause.Done>;
  /** The IDs of the messages that the session sent to this process after the launch's own. */
  readonly sent: Ref.Ref<ReadonlyArray<string>>;
  /**
   * The login state shown by `read`; `undecided` if the launch sent no message, the output ended or
   * failed, or nothing decided it in time.
   */
  readonly login: Exclude<LoginCheck, "waiting"> | "undecided";
  readonly retained: boolean;
  /** Whether the process owner acknowledged a user message of this launch. */
  readonly prompted: Effect.Effect<boolean>;
  /** Checkpoints a handled message. */
  readonly acknowledge: (message: Schema.Json) => Effect.Effect<void>;
  /** Whether the checkpoint covers every acknowledged message and the output read before it. */
  readonly covered: Effect.Effect<boolean>;
  /** The scope of the launch's process, input, and output reader. */
  readonly scope: Scope.Closeable;
}

/** What a Claude child session tracks about its Claude Code process and turns. */
export interface ClaudeState {
  /** The launch whose process the session uses; a process resume replaces it. */
  readonly current: ClaudeLaunch;
  /** Whether the saved conversation holds the task, so recovery sends the continuation instead. */
  readonly taskSaved: boolean;
  /**
   * Whether Claude runs no turn, from a result until the next model answer. A message sent
   * then starts the next turn instead of joining a running one.
   */
  readonly betweenTurns: boolean;
  /** Whether Claude reports its session state, so that its idle state ends a turn. */
  readonly reportsSessionState: boolean;
  /**
   * Whether Claude runs no turn: it reported that it is idle, or sent a result without reporting
   * session states, and no turn started since. A notification without a turn also ends a `reported`
   * turn. An answer then settles the session, unless `started` lists a message.
   */
  readonly idle: boolean;
  /**
   * Whether Claude reported a turn after it was idle, and the model hasn't answered in one since. It
   * stays true after a notification without a turn, because the next turn can follow without a report.
   */
  readonly reported: boolean;
  /**
   * The messages that Claude reported started and not over since it was last idle. Each belongs to
   * a turn, but Claude can also complete it without one.
   */
  readonly started: ReadonlyArray<OperatorMessageId>;
  /**
   * What the last turn that the model answered in ended with: its answer, or the error of a turn
   * without a result or with an empty one. `None` once the conversation took it, and before any turn.
   */
  readonly turn: Option.Option<Result.Result<string, AgentResultError>>;
  /** The API retries reported in the current turn. */
  readonly retries: number;
  /** Whether the last API retry is unresolved. */
  readonly retrying: boolean;
  /** Whether the model answered since the current Claude process started. */
  readonly answered: boolean;
  /** Whether a report showed a request on usage credits that the spec allows. */
  readonly onUsageCredits: boolean;
}
