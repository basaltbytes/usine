import { Option, Schema } from "effect";
import {
  ClaudeResultMessage,
  decodeLifecycle,
  decodeMessageAcknowledgement,
  isTurnlessNotification,
} from "./codec.ts";

/**
 * What Claude reported about a message that usine sent to its process:
 *
 * - `restored`: nothing yet, and an earlier usine process sent the message, so its place in the
 *   output is unknown. The message may not have reached Claude.
 * - `queued`: the message waits in Claude's queue and starts a turn or joins the running one.
 * - `taken`: a turn read the message, so the message starts no later turn.
 * - `dropped`: Claude cancelled the message or ended a turn without it, so no turn is expected to
 *   read it unless Claude reports it queued later.
 */
type InputReport = "restored" | "queued" | "taken" | "dropped";

const LIFECYCLE_REPORTS = {
  queued: "queued",
  started: "taken",
  completed: "taken",
  cancelled: "dropped",
} as const satisfies Record<string, InputReport>;

/** The reports by message ID. A message that this process sent has none until Claude's first. */
export type InputReports = ReadonlyMap<string, InputReport>;

/** Returns the reports for `ids`, which an earlier usine process sent to the retained process. */
export const restoredInputs = (ids: ReadonlyArray<string>): InputReports =>
  new Map(ids.map((id) => [id, "restored"]));

/** Returns the messages in `sent` that can still start a turn or join one. */
export const pendingInputs = (
  reports: InputReports,
  sent: ReadonlyArray<string>,
): ReadonlyArray<string> =>
  sent.filter((id) => {
    const report = reports.get(id);
    return report !== "taken" && report !== "dropped";
  });

/** Returns the messages in `sent` whose place in Claude's output is known. */
export const confirmedInputs = (
  reports: InputReports,
  sent: ReadonlyArray<string>,
): ReadonlyArray<string> => sent.filter((id) => reports.get(id) !== "restored");

/** Drops the restored messages that Claude never reported. */
export const dropRestored = (reports: InputReports): InputReports =>
  new Map(Array.from(reports, ([id, report]) => [id, report === "restored" ? "dropped" : report]));

/**
 * Removes the report of each restored message that was sent before a message that Claude reported.
 * Claude reads its input in order, so the restored message counts as sent like any other.
 */
const placeRestored = (reports: Map<string, InputReport>, sent: ReadonlyArray<string>) => {
  let reported = false;
  for (const id of [...sent].reverse()) {
    const report = reports.get(id);
    if (report !== "restored") reported ||= report !== undefined;
    else if (reported) reports.delete(id);
  }
};

/**
 * Applies what `message` reports about the messages in `sent`, which were sent before it arrived,
 * oldest first. A lifecycle report names one message, and `user_message_uuids` the messages that a
 * turn read. A result also counts the messages that still wait, which are the last ones. A result
 * without names read the others; a result with names left out those that Claude hasn't reported.
 */
export const readInputs = (
  reports: InputReports,
  message: Schema.Json,
  sent: ReadonlyArray<string>,
): InputReports => {
  const lifecycle = decodeLifecycle(message);
  const named = decodeMessageAcknowledgement(message);
  const result = Schema.is(ClaudeResultMessage)(message) && !isTurnlessNotification(message);
  if (Option.isNone(lifecycle) && Option.isNone(named) && !result) return reports;
  const next = new Map(reports);
  if (Option.isSome(lifecycle)) {
    const { command_uuid, state } = lifecycle.value;
    next.set(command_uuid, LIFECYCLE_REPORTS[state]);
  }
  if (Option.isSome(named)) for (const id of named.value.user_message_uuids) next.set(id, "taken");
  placeRestored(next, sent);
  if (!result) return next;
  const pending = pendingInputs(next, sent);
  const queued = pending.slice(Math.max(0, pending.length - (message.queued_turn_count ?? 0)));
  for (const id of queued) next.set(id, "queued");
  // The second pass applies the count to the restored messages that the first pass placed.
  for (const _pass of [1, 2]) {
    for (const id of pending) {
      const report = next.get(id);
      if (queued.includes(id) || report === "restored") continue;
      if (Option.isNone(named)) next.set(id, "taken");
      else if (report === undefined) next.set(id, "dropped");
    }
    placeRestored(next, sent);
  }
  return next;
};
