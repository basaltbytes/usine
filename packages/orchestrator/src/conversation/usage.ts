import { type AgentSessionEvent, SessionTokensUpdated } from "@usine/core/agent/session";
import type { RanOn } from "@usine/core/computer";
import type { EventSequence, RunningTurn, Turn, TurnEvent } from "@usine/core/conversation";
import { Array as Arr, Effect, Option } from "effect";
import type { ConversationStore } from "./store.ts";

/** How many events a page of the restart scan reads. */
const EVENT_PAGE = 500;

/** Returns `usage` with where its turn ran. */
export const ranAt = (ranOn: RanOn) => (usage: SessionTokensUpdated) =>
  SessionTokensUpdated.make({ ...usage, ranOn: Option.some(ranOn) });

export const isUsage = (event: AgentSessionEvent): event is SessionTokensUpdated =>
  event._tag === "SessionTokensUpdated";

/** The last usage that the stored events of `turn` reported. */
export const storedUsage = Effect.fn("Conversations.storedUsage")(function* (
  store: ConversationStore["Service"],
  turn: Turn,
) {
  yield* Effect.annotateCurrentSpan({ conversation: turn.conversation, turn: turn.id });
  let after: EventSequence | 0 = 0;
  let usage = Option.none<SessionTokensUpdated>();
  while (true) {
    const page: ReadonlyArray<TurnEvent> = yield* store.events(
      turn.conversation,
      after,
      EVENT_PAGE,
    );
    const own = page.flatMap(({ turn: id, event }) => (id === turn.id ? [event] : []));
    usage = Option.orElse(Arr.findLast(own, isUsage), () => usage);
    const last = page.at(-1);
    if (last === undefined || page.length < EVENT_PAGE) return usage;
    after = last.sequence;
  }
});

/**
 * The usage that `turn` continues from: `earlier`, that of the turns before it, or what the turn
 * itself reported before a restart cut it, whose tokens count although its session is lost.
 */
export const spentBefore = (
  store: ConversationStore["Service"],
  turn: RunningTurn,
  earlier: Option.Option<SessionTokensUpdated>,
) =>
  turn.state.cuts === undefined
    ? Effect.succeed(earlier)
    : Effect.map(storedUsage(store, turn), (reported) => Option.orElse(reported, () => earlier));
