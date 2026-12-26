import type { MessageEntry } from "@usine/core/message";
import { Schema } from "effect";
import { entries } from "./entry.ts";

// The label of each run state, which views carry beside the state's tag so that a client shows a
// state that it doesn't know, and the sentence of a running attempt that reconnects.

const NoData = Schema.Struct({});

/**
 * The data of the label of each run state, by code: the state's own data. `run.reconnecting` is the
 * sentence beside a running state's label.
 */
export const runStateData = {
  "run.state.pending": NoData,
  "run.state.waiting": NoData,
  "run.state.queued": NoData,
  "run.state.running": NoData,
  "run.reconnecting": Schema.Struct({
    /** The worker that the attempt runs on. */
    worker: Schema.String,
    /** Why the last try failed. */
    error: Schema.String,
  }),
  "run.state.awaiting_ci": Schema.Struct({
    /** The pushed commit whose CI the run waits for. */
    head: Schema.String,
  }),
  "run.state.succeeded": NoData,
  "run.state.handed_off": Schema.Struct({
    /** The loop of the fix run that continues the work. */
    fixLoop: Schema.String,
    fixRunId: Schema.String,
    /** The commit whose CI failed. */
    head: Schema.String,
  }),
  "run.state.failed": Schema.Struct({
    /** Whether the operator can pick one of the loop's outcomes to close the run as succeeded. */
    outcomePick: Schema.Boolean,
    /** Whether the failure ended a CI wait whose CI didn't finish. */
    unfinishedCi: Schema.Boolean,
  }),
  "run.state.canceled": Schema.Struct({
    /** The tag of the reason, such as `OperatorCanceled`. */
    reason: Schema.Literals([
      "OperatorCanceled",
      "Superseded",
      "Revoked",
      "HeadChanged",
      "PullRequestClosed",
    ]),
  }),
};

/** A code of the label of a run state, or of the sentence beside it. */
export type RunStateCode = keyof typeof runStateData;

/** The catalog entries of the labels of the run states, one per state, and of `run.reconnecting`. */
export const runStateEntries: {
  readonly [Code in RunStateCode]: MessageEntry<(typeof runStateData)[Code]["Type"]>;
} = entries(runStateData, {
  "run.state.pending": { template: "Pending" },
  "run.state.waiting": { template: "Waiting for approval" },
  "run.state.queued": { template: "Queued" },
  "run.state.running": { template: "Running" },
  "run.reconnecting": {
    template: "Reconnecting to the attempt on {worker} after a server restart. Last error: {error}",
  },
  "run.state.awaiting_ci": { template: "Waiting for CI" },
  "run.state.succeeded": { template: "Succeeded" },
  "run.state.handed_off": { template: "Handed off to {fixLoop}" },
  "run.state.failed": {
    template:
      "{outcomePick, select, true {Failed without an outcome} other {{unfinishedCi, select, true {Failed: CI didn't finish} other {Failed}}}}",
  },
  "run.state.canceled": {
    template:
      "{reason, select, Superseded {Canceled: a newer event replaced it} Revoked {Canceled: the item stopped matching the trigger} HeadChanged {Canceled: a push replaced the head} PullRequestClosed {Canceled: the pull request closed} other {Canceled}}",
  },
});
