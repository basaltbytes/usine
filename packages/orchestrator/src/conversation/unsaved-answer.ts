import { type AgentSession, type AgentSessionEvent, TextOutput } from "@usine/core/agent/session";
import { TurnError } from "@usine/core/conversation";
import { Effect, HashSet, Ref } from "effect";
import { TurnStopped } from "./turn-stopped.ts";

/**
 * Watches the texts of a turn's `session` on their way to `observe`, so that an answer whose
 * conversation can't be saved stays readable.
 */
export const watchAnswer = Effect.fnUntraced(function* (
  session: AgentSession,
  observe: (event: AgentSessionEvent) => Effect.Effect<void>,
) {
  const texts = yield* Ref.make(HashSet.empty<string>());
  return {
    /** Passes `event` on to `observe`. */
    observe: (event: AgentSessionEvent) =>
      event._tag === "TextOutput"
        ? Effect.andThen(Ref.update(texts, HashSet.add(event.text.trim())), observe(event))
        : observe(event),
    /**
     * Fails the turn that gave `answer`, because its conversation couldn't be saved for `reason`.
     * Passes the answer to `observe` first when no text of the session has it. A blank answer isn't
     * readable, so its failure doesn't refer to one.
     */
    unsaved: Effect.fn("Conversations.unsavedAnswer")(function* (
      answer: { readonly message: string; readonly usage: TurnStopped["usage"] },
      reason: string,
    ) {
      yield* Effect.annotateCurrentSpan({ conversation: session.id });
      const stopped = (message: string) =>
        TurnStopped.make({ failure: TurnError.make({ message }), usage: answer.usage });
      const text = answer.message.trim();
      if (text === "") return yield* stopped(reason);
      const reported = yield* Ref.get(texts);
      if (!HashSet.has(reported, text)) {
        yield* Effect.logInfo("The session reported its answer in no text; adding it as one", {
          conversation: session.id,
        });
        yield* observe(TextOutput.make({ session, text }));
      }
      return yield* stopped(
        `The answer above is complete, but usine couldn't save the conversation, so the supervisor won't remember this turn. ${reason}`,
      );
    }),
  };
});
