import { Effect, Ref } from "effect";
import type { ClaudeMessageState } from "./codec.ts";
import type { ClaudeLaunch } from "./state.ts";

/** Returns whether Claude cancelled or completed a message, which then starts no later turn. */
export const isEnded = (report: ClaudeMessageState | undefined): boolean =>
  report === "cancelled" || report === "completed";

/**
 * Counts the messages that the session sent to `launch` after those in `sent`, without the messages
 * that Claude cancelled or completed.
 */
export const sentSince = ({ sent: latest, reports }: ClaudeLaunch, sent: ReadonlyArray<string>) =>
  Effect.zipWith(
    Ref.get(latest),
    Ref.get(reports),
    (ids, states) => ids.filter((id) => !sent.includes(id) && !isEnded(states.get(id))).length,
  );

/**
 * Counts the messages that can start a turn after one without a result, whose last model answer came
 * after the messages in `sent`: the messages sent since, and those that Claude still queues, because
 * the model can answer after a tool call without reading a queued message.
 */
export const pendingAfter = (
  { sent: latest, reports }: ClaudeLaunch,
  sent: ReadonlyArray<string>,
) =>
  Effect.zipWith(Ref.get(latest), Ref.get(reports), (ids, states) => {
    const since = ids.filter((id) => !sent.includes(id) && !isEnded(states.get(id)));
    const queued = Array.from(states.keys()).filter((id) => states.get(id) === "queued");
    return new Set([...since, ...queued]).size;
  });
