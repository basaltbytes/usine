import { type Brand, Schema } from "effect";
import { EventId } from "../event.ts";
import { LoopName } from "../loop.ts";
import { RunState } from "./state.ts";
import { RunId } from "./id.ts";

export { RunId } from "./id.ts";

/** The work a Loop does for one Event. The engine allows at most one open Run per dedup key. */
export class Run extends Schema.Class<Run, Brand.Brand<"@usine/core/run/run/Run">>("Run")({
  /** The run's identity, unchanged across retries of its step. */
  id: RunId,
  /** The event for which this run was opened. */
  eventId: EventId,
  /** The loop whose action this run performs. */
  loop: LoopName,
  /** The lifecycle state that determines which transitions are allowed. */
  state: RunState,
  /** The time the engine opened this run. */
  openedAt: Schema.DateTimeUtc,
}) {}

/** The states of a linked CI fix Run: a canceled fix, including a revoked one, isn't linked. */
const LINKED_FIX_STATE_TAGS = [
  "Pending",
  "Waiting",
  "Queued",
  "Running",
  "AwaitingCi",
  "Succeeded",
  "HandedOff",
  "Failed",
] as const satisfies ReadonlyArray<Exclude<RunState["_tag"], "Canceled">>;

/** The newest CI fix Run admitted for a source Run's failed head, with the fix Run's state. */
export class CiFixRun extends Schema.Class<CiFixRun, Brand.Brand<"@usine/core/run/run/CiFixRun">>(
  "@usine/engine/CiFixRun",
)({
  /** The fix Run that took over the source Run's work. */
  runId: RunId,
  /** The fix Run's current state; never `Canceled`. */
  state: Schema.Literals(LINKED_FIX_STATE_TAGS),
}) {}
