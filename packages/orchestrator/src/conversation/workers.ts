import type { ConversationId, TurnId } from "@usine/core/conversation";
import type { OperatorLogin } from "@usine/core/operator";
import { type Deferred, Option } from "effect";

/** The running turn of a conversation's worker. */
export interface Active {
  readonly turn: TurnId;
  /** Stops the run. Completes only after the store has the cancellation. */
  readonly cancel: Deferred.Deferred<OperatorLogin>;
  /** Completes once the run stopped. A cut or a failure can leave the stored turn as running. */
  readonly ended: Deferred.Deferred<void>;
}

export interface Worker {
  /** Whether a message arrived after the worker last looked for a queued turn. */
  readonly pending: boolean;
  readonly active: Option.Option<Active>;
}

export const without = (id: ConversationId) => (all: Map<ConversationId, Worker>) => {
  const copy = new Map(all);
  copy.delete(id);
  return copy;
};

/** The run of `turn` on the worker of `conversation`, if it runs there. */
export const activeOn = (
  workers: ReadonlyMap<ConversationId, Worker>,
  conversation: ConversationId,
  turn: TurnId,
) =>
  Option.filter(
    Option.flatMap(Option.fromUndefinedOr(workers.get(conversation)), ({ active }) => active),
    (active) => active.turn === turn,
  );
