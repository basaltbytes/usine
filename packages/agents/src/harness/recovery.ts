import type { AgentSessionId, OperatorMessageId } from "@usine/core/agent/session";
import { Effect, Option, Ref, Schema } from "effect";
import { type ChildHost, isRemoteHost } from "../child-host/child-host.ts";
import { ChildProcessLost } from "../child-host/process.ts";
import {
  type AgentSessionError,
  ChildSessionLifecycle,
  type SessionOperationError,
} from "../runtime.ts";
import type { ContinuationPolicy } from "./continuation.ts";
import type { MessageTaken, sessionConversation } from "./conversation/conversation.ts";
import type { SessionChannel } from "./session.ts";

/**
 * Whether `error` reports a lost harness process, on any host. The recovery reopens only a remote
 * host's lost process.
 */
export const isProcessLoss = (
  error: AgentSessionError,
): error is SessionOperationError & { readonly cause: ChildProcessLost } =>
  error._tag === "SessionOperationError" && Schema.is(ChildProcessLost)(error.cause);

/** How many times in a row the new process of one recovery can be lost before the session fails. */
const MAX_CONSECUTIVE_LOSSES = 3;

/** The conversation operations that a recovery runs. */
type RecoveringConversation = Pick<
  Effect.Success<ReturnType<typeof sessionConversation>>,
  "processLost" | "processRestarted" | "recover" | "recoveryEnded" | "isClosing"
>;

/**
 * What a harness module supplies to recover its session from a lost harness process. `A` is what
 * the reopen step returns to the history read, and `R` what the steps require.
 */
export interface RecoveryOptions<A, R> {
  readonly sessionId: AgentSessionId;
  /** The host of the harness process; only a remote host's lost process is reopened. */
  readonly host: ChildHost;
  readonly channel: SessionChannel;
  readonly conversation: RecoveringConversation;
  readonly policy: ContinuationPolicy;
  /** Reads and handles the current process's output until the output ends or fails. */
  readonly read: Effect.Effect<void, AgentSessionError, R>;
  /** Releases the lost process before the reopen. */
  readonly release: Effect.Effect<void, AgentSessionError, R>;
  /**
   * Opens the saved conversation on a new process with transport `"replace"` and updates the
   * harness module's state for it. Runs inside `policy.reopen`.
   */
  readonly reopen: Effect.Effect<A, AgentSessionError, R>;
  /** Reads the history that the reopen returned; succeeds with whether the history is empty. */
  readonly history: (reopened: A) => Effect.Effect<boolean, AgentSessionError, R>;
  /** Sends an input for `conversation.recover`. */
  readonly send: (
    message: string,
    id?: OperatorMessageId,
  ) => Effect.Effect<MessageTaken, AgentSessionError>;
  /** Fails the session. */
  readonly fail: (error: AgentSessionError) => Effect.Effect<void, never, R>;
  /** The failure of an output that ends without a result. */
  readonly ended: AgentSessionError;
  /** The warning for a lost process. */
  readonly lost: string;
  /** The line logged at Info after a recovery sent the continuation, if any. */
  readonly recovered?: string;
  /** Fields for the module's log lines and spans, besides the session ID. */
  readonly annotations?: Readonly<Record<string, string>>;
}

/** The recovery of one session from lost harness processes; `R` is what its steps require. */
interface SessionRecovery<R> {
  /**
   * Reads the current process's output until the attempt stops, the session ends, or the
   * conversation closes, and reopens a remote host's lost process. Fails the session when the
   * output ends without a result or fails otherwise. Fork it in the session's scope.
   */
  readonly loop: Effect.Effect<void, never, R>;
  /**
   * Reports the failure `error` of an operation outside the loop. Fails with `error` unless it is
   * a remote host's lost process. Leaves a lost process to the loop while the loop reads or fails
   * the session, because the loop's read fails with the same loss, skips it once the session ended or the conversation
   * closes, and recovers it otherwise. While the attempt stops, it never returns, so the caller
   * doesn't continue.
   */
  readonly report: (error: AgentSessionError) => Effect.Effect<void, AgentSessionError, R>;
}

/**
 * Makes the recovery of `options`' session. A recovery ends the conversation's wait for background
 * work, releases the lost process, reopens the saved conversation inside `policy.reopen`, reads
 * its history, ends the calls in flight, resets the conversation's inbox, and sends the
 * continuation with `conversation.recover`. The conversation holds operator actions from
 * `processLost` until the recovery ends, so none reaches the new process before the reset. A remote
 * process that is lost during a recovery is recovered again, up to three times in a row.
 */
export const sessionRecovery = Effect.fn("HarnessRecovery.make")(function* <A, R>(
  options: RecoveryOptions<A, R>,
) {
  const { channel, conversation, policy } = options;
  const fields = { sessionId: options.sessionId, ...options.annotations };
  yield* Effect.annotateCurrentSpan(fields);
  const lifecycle = yield* ChildSessionLifecycle.current;
  const reading = yield* Ref.make(false);

  /** Returns the reason why the session needs no more reads, or `None` while it does. */
  const ending = Effect.gen(function* () {
    if (yield* lifecycle.isStopping) return Option.some("attempt stopping" as const);
    if (yield* channel.isTerminal) return Option.some("session ended" as const);
    if (yield* conversation.isClosing) return Option.some("conversation closing" as const);
    return Option.none();
  });

  /** Returns the loss of a remote harness process that `error` reports, or `None`. */
  const lostProcess = (error: AgentSessionError): Option.Option<ChildProcessLost> =>
    isRemoteHost(options.host) && isProcessLoss(error) ? Option.some(error.cause) : Option.none();

  /** Recovers the session from the loss `lost` once. */
  const recoverOnce = Effect.fn("HarnessRecovery.recoverOnce")(function* (lost: ChildProcessLost) {
    yield* Effect.annotateCurrentSpan({ ...fields, exitCode: lost.exitCode });
    yield* Effect.logWarning(options.lost, { ...fields, exitCode: lost.exitCode });
    yield* conversation.processLost;
    yield* options.release;
    const reopened = yield* policy.reopen(options.reopen);
    const empty = yield* options.history(reopened);
    const interrupted = yield* channel.endToolsInFlight;
    yield* conversation.processRestarted;
    yield* conversation.recover(interrupted, options.send, empty);
    if (options.recovered !== undefined) yield* Effect.logInfo(options.recovered, fields);
  });

  /**
   * Recovers the session from the loss `lost`, and again each time that the new process is lost
   * during the recovery, until a recovery succeeds or fails otherwise. Fails with the loss of the
   * new process when it is lost `MAX_CONSECUTIVE_LOSSES` times in a row. Stops recovering once the
   * session needs no more reads. Ends the conversation's recovery however it ends.
   */
  const recover = Effect.fn("HarnessRecovery.recover")(function* (lost: ChildProcessLost) {
    yield* Effect.annotateCurrentSpan(fields);
    let loss = lost;
    for (let recoveries = 1; ; recoveries++) {
      const recovered = yield* Effect.result(recoverOnce(loss));
      if (recovered._tag === "Success") return;
      const again = lostProcess(recovered.failure);
      if (Option.isNone(again)) return yield* recovered.failure;
      const reason = yield* ending;
      if (Option.isSome(reason))
        return yield* Effect.logInfo(
          "The new harness process was lost during the recovery; skipping another recovery",
          { ...fields, recoveries, reason: reason.value },
        );
      if (recoveries >= MAX_CONSECUTIVE_LOSSES) {
        yield* Effect.logWarning(
          "The new harness process was lost during three recoveries in a row; failing the session",
          { ...fields, recoveries, exitCode: again.value.exitCode },
        );
        return yield* recovered.failure;
      }
      yield* Effect.logWarning(
        "The new harness process was lost during the recovery; recovering again",
        { ...fields, recoveries, exitCode: again.value.exitCode },
      );
      loss = again.value;
    }
  }, Effect.ensuring(conversation.recoveryEnded));

  const loop = Effect.gen(function* () {
    yield* Ref.set(reading, true);
    for (;;) {
      const read = yield* Effect.result(options.read);
      const reason = yield* ending;
      if (Option.isSome(reason))
        return yield* Effect.logInfo("Session stopped reading its harness output", {
          ...fields,
          reason: reason.value,
        });
      if (read._tag === "Success") return yield* options.fail(options.ended);
      const lost = lostProcess(read.failure);
      if (Option.isNone(lost)) return yield* options.fail(read.failure);
      yield* recover(lost.value);
    }
  }).pipe(Effect.catch(options.fail), Effect.ensuring(Ref.set(reading, false)));

  const report = Effect.fn("HarnessRecovery.report")(function* (error: AgentSessionError) {
    yield* Effect.annotateCurrentSpan({ ...fields, errorTag: error._tag });
    const reason = yield* ending;
    if (Option.isSome(reason) && reason.value === "attempt stopping") {
      yield* Effect.logInfo("Skipping the report of a failed operation", {
        ...fields,
        errorTag: error._tag,
        reason: reason.value,
      });
      return yield* Effect.never;
    }
    const lost = lostProcess(error);
    if (Option.isNone(lost)) return yield* error;
    if (Option.isSome(reason))
      return yield* Effect.logInfo("Skipping the report of a lost harness process", {
        ...fields,
        reason: reason.value,
      });
    if (yield* Ref.get(reading))
      return yield* Effect.logInfo(
        "An operation failed with the lost harness process; the read loop recovers the session",
        fields,
      );
    yield* recover(lost.value);
  });

  return { loop, report } satisfies SessionRecovery<R>;
});
