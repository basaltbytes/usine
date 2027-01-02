import type { AgentSession } from "@usine/core/agent/session";
import { Array as Arr, Effect, Fiber, Option, Predicate, Ref } from "effect";
import { Answer, type WaitTimer } from "./background.ts";
import type { MessageTaken } from "./conversation.ts";
import type { ConversationState } from "./state.ts";

/** The changes of a conversation's answer. The caller of each holds the conversation's lock. */
export const answerChanges = ({
  session,
  state,
}: {
  readonly session: AgentSession;
  readonly state: Ref.Ref<ConversationState>;
}) => {
  /**
   * Applies `f` to the conversation state and returns the state before it. Every change of the
   * answer goes through here, except a change of a waiting answer's timers: a `Waiting` answer that
   * `f` replaces or drops stops its timers, except `running`, the timer that ends that wait and
   * calls this. A `Waiting` answer with the same timers continues the same wait. The caller holds
   * the mutex.
   */
  const transition = (f: (current: ConversationState) => ConversationState, running?: WaitTimer) =>
    Effect.gen(function* () {
      const [previous, next] = yield* Ref.modify(state, (current) => {
        const updated = f(current);
        return [[current, updated] as const, updated];
      });
      const replaced = Option.filter(
        Option.filter(previous.answer, Answer.$is("Waiting")),
        (waiting) =>
          !Option.exists(
            next.answer,
            (answer) => Answer.$is("Waiting")(answer) && answer.timers === waiting.timers,
          ),
      );
      if (Option.isNone(replaced)) return previous;
      const { timers } = replaced.value;
      yield* Fiber.interruptAll(
        Arr.getSomes(
          (["limit", "grace"] as const)
            .filter((timer) => timer !== running)
            .map((timer) => timers[timer]),
        ),
      );
      // A dropped wait, or one that its own timer ends, logs why where it ends.
      if (running === undefined && (Option.isSome(next.answer) || next.closing))
        yield* Effect.logInfo(
          next.closing
            ? "A later final answer cancels the previous wait for background work"
            : "A later answer replaces the answer that waits for background work; stopping its wait",
          {
            sessionId: session.id,
            replacedBy: Option.match(next.answer, {
              onNone: () => "Final",
              onSome: ({ _tag }) => _tag,
            }),
            limit: Option.isSome(timers.limit),
            grace: Option.isSome(timers.grace),
          },
        );
      return previous;
    });

  /**
   * Applies `f` to the state for operator input that the harness accepted, which asks for a turn. That
   * turn's answer replaces the current one: a waiting answer stays until the turn starts, because
   * its limit still returns it, and a kept answer or an idle report is dropped. Unless the harness
   * `taken` the input with `read`, the dropped answer returns if the input ends without a turn.
   * Returns the state before. The caller holds the mutex.
   */
  const requestTurn = (
    taken: MessageTaken | "unsent",
    f: (current: ConversationState) => ConversationState,
  ) =>
    Effect.gen(function* () {
      const read = taken === "read";
      const waits = Answer.$is("Waiting");
      const previous = yield* transition((current) => {
        const next = f(current);
        return {
          ...next,
          answer: Option.filter(current.answer, waits),
          dropped: read
            ? Option.none()
            : Option.orElse(
                Option.filter(current.answer, Predicate.not(waits)),
                () => current.dropped,
              ),
          requested: Option.some({
            read: read || Option.exists(current.requested, (request) => request.read),
            paused: current.paused || Option.exists(current.requested, ({ paused }) => paused),
            released:
              !next.held &&
              (current.held || Option.exists(current.requested, ({ released }) => released)),
          }),
        };
      });
      const replaced = Option.orElse(previous.answer, () => previous.dropped);
      if (Option.isSome(replaced))
        yield* Effect.logInfo(
          "The operator's input asks for a turn that replaces the last answer",
          {
            sessionId: session.id,
            answer: replaced.value._tag,
            taken,
          },
        );
      return previous;
    });

  return { transition, requestTurn };
};
