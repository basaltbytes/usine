import { type AgentSession, SessionIdle, SessionResumed } from "@usine/core/agent/session";
import { type Data, Effect, Option, Predicate, Ref } from "effect";
import { isProcessLoss } from "../../child-host/loss.ts";
import { type AgentSessionError, hasReportMarker } from "../../runtime.ts";
import type { SessionChannel } from "../session.ts";
import { Answer, type AwaitedReport } from "./background.ts";
import type { MessageTaken } from "./conversation.ts";
import type { ConversationState } from "./state.ts";

interface ReplyOptions {
  readonly session: AgentSession;
  readonly channel: SessionChannel;
  readonly state: Ref.Ref<ConversationState>;
  /** Applies `f` to the state and returns the state before it. */
  readonly transition: (
    f: (current: ConversationState) => ConversationState,
  ) => Effect.Effect<ConversationState>;
}

/** Tells an answer to the operator from the agent's report. The caller holds the conversation's lock. */
export const operatorReply = ({ session, channel, state, transition }: ReplyOptions) => {
  /** Whether an answer now replies to the operator: no tool call started after the last operator input. */
  const repliesToOperator = Effect.gen(function* () {
    const calls = yield* channel.toolCalls;
    const { operatorInput } = yield* Ref.get(state);
    return Option.exists(operatorInput, (at) => at === calls);
  });

  /**
   * Records the harness's own input: it resumes a session that last reported idle and doesn't reply
   * to the operator.
   */
  const ownInput = Effect.gen(function* () {
    const current = yield* transition((latest) => ({
      ...latest,
      answer: Option.filter(latest.answer, Predicate.not(Answer.$is("Idle"))),
      idleReported: false,
      operatorInput: Option.none(),
    }));
    if (current.idleReported) yield* channel.emit(SessionResumed.make({ session }));
    if (Option.isSome(current.operatorInput))
      yield* Effect.logInfo(
        "The harness sent its own continuation input; the next answer no longer replies to the operator",
        { sessionId: session.id },
      );
  });

  /**
   * Keeps `report` as the idle report, which waits for the operator. A report that answers the
   * operator still does after the session's own input, if no turn followed that input.
   */
  const reportIdle = Effect.fn("SessionConversation.reportIdle")(function* (
    report: Omit<Data.TaggedEnum.Value<Answer, "Idle">, "_tag">,
  ) {
    yield* Effect.annotateCurrentSpan({ sessionId: session.id });
    const { answersOperator: answeredOperator } = report;
    const calls = yield* channel.toolCalls;
    const { held, paused } = yield* transition((current) => ({
      ...current,
      operatorInput: answeredOperator ? Option.some(calls) : current.operatorInput,
      answer: Option.some(Answer.Idle(report)),
      dropped: Option.none(),
      requested: Option.none(),
      idleReported: true,
    }));
    yield* channel.emit(
      SessionIdle.make({ session, message: Option.some(report.message), answeredOperator }),
    );
    yield* Effect.logInfo("Session is idle and waits for the operator", {
      sessionId: session.id,
      held,
      paused,
      answeredOperator,
      until: report.until,
    });
  });

  /**
   * Keeps `report`, which no turn followed, as the idle report until the operator's next message,
   * also without a Hold or pause.
   */
  const awaitMessage = (report: AwaitedReport) => reportIdle({ ...report, until: "message" });

  return { repliesToOperator, ownInput, reportIdle, awaitMessage };
};

interface ConcludeOptions {
  readonly session: AgentSession;
  readonly channel: SessionChannel;
  readonly state: Ref.Ref<ConversationState>;
  /** Whether an answer now replies to the operator. */
  readonly repliesToOperator: Effect.Effect<boolean>;
  /** Returns `message`, or keeps it as the idle report under operator supervision. */
  readonly finish: (message: string) => Effect.Effect<void, AgentSessionError>;
  /** Starts a turn that goes on with the task. */
  readonly startOwnTurn: Effect.Effect<MessageTaken | void, AgentSessionError>;
  /**
   * Records that the harness `taken` the input of this turn in place of the answer `reply`, so that
   * no earlier answer or input counts.
   */
  readonly started: (reply: string, taken: MessageTaken | void) => Effect.Effect<void>;
}

/**
 * Finishes with `message`, the answer of a turn that ended, as `finish` does, unless it only
 * replies to the operator in an unsupervised session: then starts a turn that goes on with the
 * task, whose answer the session returns instead, and runs `beforeTurn` before that. A reply that
 * starts with a report marker is the agent's report. The caller holds the conversation's lock.
 */
export const concludeTurn = ({ session, channel, state, ...options }: ConcludeOptions) =>
  Effect.fn("SessionConversation.conclude")(function* (
    message: string,
    beforeTurn: Effect.Effect<void> = Effect.void,
  ) {
    const fields = { sessionId: session.id };
    yield* Effect.annotateCurrentSpan(fields);
    if (yield* channel.isTerminal) return;
    const { held, paused, recovery } = yield* Ref.get(state);
    if (held || paused || !(yield* options.repliesToOperator))
      return yield* options.finish(message);
    if (hasReportMarker(message)) {
      yield* Effect.logInfo("The reply to the operator has a report marker; returning it", fields);
      return yield* options.finish(message);
    }
    if (Option.isSome(recovery))
      return yield* Effect.logInfo(
        "The answer only replies to the operator; the running recovery sends the continuation",
        fields,
      );
    yield* Effect.logInfo(
      "The answer only replies to the operator; starting a turn that goes on with the task",
      fields,
    );
    yield* beforeTurn;
    // A wait timer has no caller that handles the failure. The harness's read loop handles a lost
    // process.
    const taken = yield* options.startOwnTurn.pipe(
      Effect.tapError((error) => (isProcessLoss(error) ? Effect.void : channel.fail(error))),
    );
    yield* options.started(message, taken);
  });
