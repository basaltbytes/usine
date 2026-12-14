import type { MessageEntry } from "@usine/core/message";
import { Schema } from "effect";
import { entries } from "./entry.ts";

// The data of the reasons that a `can` entry gives for a refused action, beside `access.denied`
// and the `merge.*` refusals, whose codes are API errors.

const NoData = Schema.Struct({});

/** The data of the reasons that the core gives in a refused `can` entry, by code. */
export const reasonData = {
  "auth.member_required": Schema.Struct({
    /**
     * What the credential would do as a member: talk to the supervisor, manage tokens, or run an
     * operation through its button.
     */
    action: Schema.Literals(["converse", "manage_tokens", "call_operation"]),
  }),
  "auth.browser_session_required": NoData,
  "run.not_waiting": Schema.Struct({
    /** The run state's tag, such as `Running`. */
    state: Schema.String,
  }),
  "run.not_retryable": NoData,
  "run.not_failed": NoData,
  "run.failure_resolved": NoData,
  "run.no_workflow_to_rerun": NoData,
  "run.ci_not_unfinished": NoData,
  "run.no_outcome_to_pick": NoData,
  "run.closed": NoData,
  "run.not_finished": NoData,
  "run.not_running": NoData,
  "usine.loop_paused": Schema.Struct({ loop: Schema.String }),
  "usine.loop_not_paused": Schema.Struct({ loop: Schema.String }),
  "supervisor.answer_required": NoData,
  "usine.need_dismissed": NoData,
  "usine.need_not_dismissed": NoData,
  "usine.worker_preflight_running": Schema.Struct({ worker: Schema.String }),
  "usine.worker_preflight_unavailable": Schema.Struct({ worker: Schema.String }),
  "usine.worker_attempts_running": Schema.Struct({
    worker: Schema.String,
    running: Schema.Int,
    /** What waits for the attempts to end: a preflight, or discarding the Worker's leftovers. */
    action: Schema.Literals(["preflight", "discard_leftovers"]),
  }),
};

/** A code of a reason that the core gives in a refused `can` entry. */
export type ReasonCode = keyof typeof reasonData;

/** The catalog entries of the reasons of refused `can` entries, one per code. */
export const reasonEntries: {
  readonly [Code in ReasonCode]: MessageEntry<(typeof reasonData)[Code]["Type"]>;
} = entries(reasonData, {
  "auth.member_required": {
    template:
      "{action, select, converse {Sign in as a member to talk to the supervisor.} call_operation {Sign in as a member to run this operation.} other {Sign in as a member to manage tokens.}}",
  },
  "auth.browser_session_required": {
    template: "Sign in with a browser session to manage tokens.",
  },
  "run.not_waiting": {
    template: "This run isn't waiting for approval.",
  },
  "run.not_retryable": {
    template: "Only a failed run, or one waiting for provider capacity, can be retried.",
  },
  "run.not_failed": { template: "This run hasn't failed." },
  "run.failure_resolved": { template: "The latest failure of this run is already resolved." },
  "run.no_workflow_to_rerun": { template: "This failure lists no incomplete workflow runs." },
  "run.ci_not_unfinished": {
    template: "This run's failure didn't end a CI wait whose CI didn't finish.",
  },
  "run.no_outcome_to_pick": {
    template: "This run's failure isn't a report without an outcome that usine could apply.",
  },
  "run.closed": { template: "This run is closed." },
  "run.not_finished": { template: "Only a succeeded or canceled run can run again." },
  "run.not_running": { template: "This run has no running attempt." },
  "usine.loop_paused": { template: "Loop {loop} is already paused." },
  "usine.loop_not_paused": { template: "Loop {loop} isn't paused." },
  "supervisor.answer_required": { template: "Answer the request in its conversation." },
  "usine.need_dismissed": { template: "This need is already dismissed." },
  "usine.need_not_dismissed": { template: "This need isn't dismissed." },
  "usine.worker_preflight_running": {
    template: "A preflight is already running on worker {worker}.",
  },
  "usine.worker_preflight_unavailable": {
    template: "Preflight is available after the GitHub App is set up.",
  },
  "usine.worker_attempts_running": {
    template:
      "Attempts still run on worker {worker}. {action, select, preflight {Run preflight after they end.} other {Discard its leftovers after they end.}}",
  },
});
