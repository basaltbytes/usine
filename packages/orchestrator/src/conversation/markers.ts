import { DateTime, Effect } from "effect";
import type { ReadMarker } from "./model.ts";

/**
 * Returns whether `marker` replaces the member's `stored` marker: it reads a later message, or the
 * same message no earlier.
 */
export const supersedes = (marker: ReadMarker, stored: ReadMarker): boolean =>
  marker.through === stored.through
    ? DateTime.isGreaterThanOrEqualTo(marker.at, stored.at)
    : marker.through > stored.through;

const position = ({ through, at }: ReadMarker) => ({ through, at: DateTime.formatIso(at) });

/** Logs that the store kept `retained` instead of `attempted`. */
export const logRetained = (attempted: ReadMarker, retained: ReadMarker) =>
  Effect.logInfo("Read marker skipped: the stored marker is further along", {
    conversation: attempted.conversation,
    member: attempted.member,
    attempted: position(attempted),
    retained: position(retained),
  });
