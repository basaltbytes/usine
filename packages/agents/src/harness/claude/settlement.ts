import type { AgentSession } from "@usine/core/agent/session";
import { Duration, Effect, Option, Ref } from "effect";
import type { AgentSessionError } from "../../runtime.ts";
import { AgentResultError } from "../../runtime.ts";
import { BACKGROUND_TURN_GRACE } from "../conversation/background.ts";
import type { sessionConversation } from "../conversation/conversation.ts";
import { confirmedInputs, dropRestored, pendingInputs } from "./inputs.ts";
import type { ClaudeState } from "./state.ts";

interface SettlementOptions {
  readonly session: AgentSession;
  readonly state: Ref.Ref<ClaudeState>;
  readonly conversation: Pick<
    Effect.Success<ReturnType<typeof sessionConversation>>,
    "finishUnlessUnread" | "failUnlessUnread" | "turnSkipped" | "inputCancelled" | "unread"
  >;
  /** The restored messages that an earlier usine process sent to the retained process. */
  readonly submitted: ReadonlyArray<string>;
}

/**
 * Decides what a Claude session does once Claude runs no turn: it answers, fails without an
 * answer, or returns to the answer from before, unless a message that Claude hasn't read starts
 * another turn. The session keeps the ended turn until then, because Claude can cancel the message.
 */
export const turnSettlement = Effect.fn("ClaudeRuntime.turnSettlement")(function* ({
  session,
  state,
  conversation,
  submitted,
}: SettlementOptions) {
  yield* Effect.annotateCurrentSpan({ sessionId: session.id });
  const scope = yield* Effect.scope;

  /** The IDs of the messages that usine sent to the current process, oldest first. */
  const sentInputs = Effect.gen(function* () {
    const { current } = yield* Ref.get(state);
    const sent = yield* Ref.get(current.sent);
    return current.retained ? [...submitted, ...sent] : sent;
  });

  /**
   * Counts the messages that can start another turn. In a turn without a result, Claude names no
   * message that it folded in, so an own input without a report that was sent before the turn's
   * last model answer doesn't count, and an operator message counts until it is read.
   */
  const pendingAfter = ({ unfinishedTurn, inputs }: ClaudeState) =>
    Effect.gen(function* () {
      const sent = yield* sentInputs;
      const pending = pendingInputs(inputs, sent);
      if (Option.isNone(unfinishedTurn)) return pending.length;
      const answeredAfter = unfinishedTurn.value;
      const unread = (yield* conversation.unread).map(({ id }) => String(id));
      const starting = pending.filter(
        (id) => inputs.has(id) || unread.includes(id) || !answeredAfter.includes(id),
      );
      // A paused session sends these with the operator's next message.
      const unsent = unread.filter((id) => !sent.includes(id));
      return starting.length + unsent.length;
    });

  const unanswered: AgentSessionError = AgentResultError.make({
    sessionId: Option.some(session.id),
    message: "The agent session ended without an answer",
  });

  const settleTurn = Effect.gen(function* () {
    const { completedTurn, unfinishedTurn } = yield* Ref.get(state);
    /** Counts under the conversation's lock; a turn that runs counts as input. */
    const unread = Effect.gen(function* () {
      const latest = yield* Ref.get(state);
      if (
        !latest.atRest ||
        latest.completedTurn !== completedTurn ||
        latest.unfinishedTurn !== unfinishedTurn
      )
        return 1;
      const unidentified = Option.match(completedTurn, {
        onNone: () => 0,
        onSome: (turn) => turn.unidentified,
      });
      const count = (yield* pendingAfter(latest)) + unidentified;
      if (count === 0)
        yield* Ref.update(state, (current) => ({ ...current, completedTurn: Option.none() }));
      return count;
    });
    if (Option.isSome(completedTurn) && completedTurn.value.answer !== "")
      return yield* conversation.finishUnlessUnread(completedTurn.value.answer, unread);
    if (Option.isSome(completedTurn) || Option.isSome(unfinishedTurn))
      return yield* conversation.failUnlessUnread(unanswered, unread);
    yield* conversation.turnSkipped(unread);
  });

  /**
   * Settles the last turn without the restored messages that Claude hasn't reported within
   * `BACKGROUND_TURN_GRACE`: they never reached Claude, because it reports each message that it reads.
   */
  const settleWithoutRestored = Effect.gen(function* () {
    yield* Effect.sleep(BACKGROUND_TURN_GRACE);
    const missing = yield* Ref.modify(state, (current) => {
      const reported = confirmedInputs(current.inputs, submitted);
      const missing = submitted.length - reported.length;
      return current.atRest && current.current.retained && missing > 0
        ? [missing, { ...current, inputs: dropRestored(current.inputs) }]
        : [0, current];
    });
    if (missing === 0) return;
    yield* Effect.logWarning(
      "Claude never reported restored operator messages; the session no longer waits for them",
      { sessionId: session.id, missing },
    );
    yield* settleTurn;
  });

  /** Settles the last turn, unless Claude runs a turn. */
  const settle = Effect.gen(function* () {
    yield* settleTurn;
    const { current, inputs } = yield* Ref.get(state);
    const missing = current.retained
      ? submitted.length - confirmedInputs(inputs, submitted).length
      : 0;
    if (missing === 0) return;
    yield* Effect.logInfo("The session waits for Claude's report of restored operator messages", {
      sessionId: session.id,
      missing,
      grace: Duration.format(BACKGROUND_TURN_GRACE),
    });
    yield* Effect.forkIn(settleWithoutRestored, scope);
  }).pipe(Effect.withSpan("ClaudeRuntime.settle", { attributes: { sessionId: session.id } }));

  return {
    unanswered,
    settle,
    /** Records that Claude cancelled message `id`, and settles the last turn. */
    cancelled: (id: string) => conversation.inputCancelled(id).pipe(Effect.andThen(settle)),
    /** Returns to the answer from before a reported turn that ran no model turn. */
    skipped: conversation.turnSkipped(Effect.flatMap(Ref.get(state), pendingAfter)),
  };
});
