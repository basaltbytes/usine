import type { MessageEntry } from "@usine/core/message";
import { Schema } from "effect";
import { entries } from "./entry.ts";

// The data of the reasons that a `can` entry gives for a refused action, beside `access.denied`
// and the `merge.*` refusals, whose codes are API errors.

const NoData = Schema.Struct({});

/** The data of the reasons that the core gives in a refused `can` entry, by code. */
export const reasonData = {
  "auth.app_setup": NoData,
  "auth.app_sign_in": NoData,
  "auth.app_confirm": NoData,
  "auth.app_link": NoData,
  "auth.app_github": NoData,
  "auth.app_continue": NoData,
  "auth.app_approve": NoData,
  "auth.app_deny": NoData,
  "auth.app_desktop": NoData,
  "auth.app_forever": NoData,
  "auth.app_return": NoData,
  "auth.app_created": NoData,
  "auth.app_create": NoData,
  "auth.app_signed_in": NoData,
  "auth.app_terminal": NoData,
  "auth.app_denied": NoData,
  "auth.app_loopback": Schema.Struct({ port: Schema.String }),
  "auth.app_no_ui": Schema.Struct({ result: Schema.String }),
  "auth.app_details": Schema.Struct({
    name: Schema.String,
    origin: Schema.String,
    login: Schema.String,
    returnTo: Schema.String,
    expiry: Schema.String,
  }),
  "auth.app_manifest": Schema.Struct({ name: Schema.String, origin: Schema.String }),
  "auth.app_scopes": Schema.Struct({ scopes: Schema.String }),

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
  "run.ci_not_unfinished": NoData,
  "run.no_outcome_to_pick": NoData,
  "run.closed": NoData,
  "run.not_finished": NoData,
  "run.not_running": NoData,
  "usine.loop_paused": Schema.Struct({ loop: Schema.String }),
  "usine.loop_not_paused": Schema.Struct({ loop: Schema.String }),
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
  "auth.app_setup": { template: "Finish setup before signing in to an app." },
  "auth.app_sign_in": { template: "Sign in to authorize this app." },
  "auth.app_confirm": { template: "Authorize this app?" },
  "auth.app_link": { template: "Paste the link or token from usine sign-in-link." },
  "auth.app_github": { template: "Sign in with GitHub" },
  "auth.app_continue": { template: "Sign in" },
  "auth.app_approve": { template: "Approve" },
  "auth.app_deny": { template: "Deny" },
  "auth.app_desktop": { template: "the usine desktop app on this computer" },
  "auth.app_forever": { template: "when you revoke the token" },
  "auth.app_return": { template: "Return to the app to continue." },
  "auth.app_created": { template: "The GitHub App was created." },
  "auth.app_create": { template: "Continue to GitHub" },
  "auth.app_signed_in": { template: "You are signed in." },
  "auth.app_terminal": { template: "The terminal is signed in. You can close this tab." },
  "auth.app_denied": { template: "Sign-in was denied. You can close this tab." },
  "auth.app_loopback": { template: "a program on this computer, port {port}" },
  "auth.app_no_ui": { template: "{result} This instance serves no web UI." },
  "auth.app_details": {
    template:
      "The client identifies itself as {name}. It wants to sign in as {login} on {origin}. The answer returns to {returnTo}. Access expires {expiry}.",
  },
  "auth.app_manifest": { template: "Create the GitHub App {name} for {origin}." },
  "auth.app_scopes": { template: "Permissions: {scopes}" },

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
