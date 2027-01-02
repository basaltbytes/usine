import { type AgentSession, SessionResumed } from "@usine/core/agent/session";
import { markedOutcome } from "@usine/core/loop";
import { Effect, Option, Predicate, Ref } from "effect";
import { type AgentSessionError, reportedOutcome } from "../../runtime.ts";
import type { SessionChannel } from "../session.ts";
import { Answer } from "./background.ts";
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
export const operatorReply = ({ session, channel, state, transition }: ReplyOptions) => ({
  /** Whether an answer now replies to the operator: no tool call started after the last operator input. */
  repliesToOperator: Effect.gen(function* () {
    const calls = yield* channel.toolCalls;
    const { operatorInput } = yield* Ref.get(state);
    return Option.exists(operatorInput, (at) => at === calls);
  }),

  /**
   * Records the harness's own input: it resumes a session that last reported idle and doesn't reply
   * to the operator.
   */
  ownInput: Effect.gen(function* () {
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
  }),
});

interface ConcludeOptions {
  readonly session: AgentSession;
  readonly channel: SessionChannel;
  readonly state: Ref.Ref<ConversationState>;
  /** Whether an answer now replies to the operator. */
  readonly repliesToOperator: Effect.Effect<boolean>;
  /** Returns `message`, or keeps it as the idle report under operator supervision. */
  readonly finish: (message: string) => Effect.Effect<void, AgentSessionError>;
  /** Starts a turn that goes on with the task. */
  readonly startOwnTurn: Effect.Effect<unknown, AgentSessionError>;
  /** Records that this turn started, so that no earlier answer or input counts. */
  readonly started: Effect.Effect<void>;
}

/**
 * Finishes with `message`, the answer of a turn that ended, as `finish` does, unless it only
 * replies to the operator in an unsupervised session: then starts a turn that goes on with the
 * task, whose answer the session returns instead. A reply that starts with a report marker is the
 * agent's report. The caller holds the conversation's lock.
 */
export const concludeTurn = ({ session, channel, state, ...options }: ConcludeOptions) =>
  Effect.fn("SessionConversation.conclude")(function* (message: string) {
    const fields = { sessionId: session.id };
    yield* Effect.annotateCurrentSpan(fields);
    if (yield* channel.isTerminal) return;
    const { held, paused, recovery } = yield* Ref.get(state);
    if (held || paused || !(yield* options.repliesToOperator))
      return yield* options.finish(message);
    if (
      Option.isSome(reportedOutcome(Option.some(session.id), message)) ||
      Option.isSome(markedOutcome(message))
    ) {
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
    // A wait timer has no caller that handles the failure. The harness's read loop handles a lost
    // process, whose class isn't imported because its module also loads the process owner.
    yield* options.startOwnTurn.pipe(
      Effect.tapError((error) =>
        error._tag === "SessionOperationError" &&
        Predicate.isTagged(error.cause, "ChildProcessLost")
          ? Effect.void
          : channel.fail(error),
      ),
    );
    yield* options.started;
  });
