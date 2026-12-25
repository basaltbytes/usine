import type { Cause, Effect, Option, Queue, Ref, Schema, Scope } from "effect";
import type { SessionOperationError } from "../../runtime.ts";
import type { LoginCheck } from "./codec.ts";
import type { InputReports } from "./inputs.ts";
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

/** A turn whose result arrived. */
interface CompletedTurn {
  /** The turn's answer, which is empty only if queued user turns followed the result. */
  readonly answer: string;
  /** How many of the queued user turns are of messages that this process doesn't know. */
  readonly unidentified: number;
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
  /** Whether Claude runs no turn: from its idle state until it reports a turn or the model answers. */
  readonly atRest: boolean;
  /** What Claude reported about the messages that usine sent to its process. */
  readonly inputs: InputReports;
  /**
   * The last turn, from its result until the session answers with it or another turn starts. The
   * session keeps the turn while a message that Claude hasn't read can start another one.
   */
  readonly completedTurn: Option.Option<CompletedTurn>;
  /**
   * The launch's `sent` messages at the last model answer of a turn whose result hasn't arrived, or
   * `None` if no such turn answered.
   */
  readonly unfinishedTurn: Option.Option<ReadonlyArray<string>>;
  /** The API retries reported in the current turn. */
  readonly retries: number;
  /** Whether the last API retry is unresolved. */
  readonly retrying: boolean;
  /** Whether the model answered since the current Claude process started. */
  readonly answered: boolean;
  /** Whether a report showed a request on usage credits that the spec allows. */
  readonly onUsageCredits: boolean;
}
