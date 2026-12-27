import { EFFECT_MOMENTS } from "@usine/core/effect";
import type { MessageEntry } from "@usine/core/message";
import { LoopEvaluationStage } from "@usine/core/plugin";
import { Schema } from "effect";
import { entries } from "./entry.ts";

// The data of each need's notice. A key that a template names is a string, an integer, or a
// boolean; `""` stands for a value that the need doesn't have. No template holds an instant: a
// client shows the need's timestamps from its typed fields.

const RunStateTag = Schema.Literals([
  "Pending",
  "Waiting",
  "Queued",
  "Running",
  "AwaitingCi",
  "Succeeded",
  "HandedOff",
  "Failed",
]);

const labelFields = {
  /** The label change that GitHub refused, or `none`. */
  labelChange: Schema.Literals(["none", "add", "remove", "both"]),
  labelMoment: Schema.Literals([...EFFECT_MOMENTS, "none"]),
  /** The labels, separated by commas. */
  labelsAdded: Schema.String,
  labelsRemoved: Schema.String,
  /** GitHub's answer, without a final period. */
  labelError: Schema.String,
};

/** The data of a failed run's notice: its loop, the failure, the fix run, and refused inline effects. */
export const RunFailureData = Schema.Struct({
  loop: Schema.String,
  repository: Schema.String,
  runId: Schema.String,
  /** The failure's tag, such as `AgentFailure`. */
  failure: Schema.String,
  /** The failure's own text, such as the agent's message or question, as a sentence. */
  detail: Schema.NonEmptyString,
  /** The agent, harness label, and model of a `ConfigurationFailure`. */
  agent: Schema.String,
  harnessLabel: Schema.String,
  model: Schema.String,
  /** The limit that a `RunawayFailure` reached. */
  ceiling: Schema.Literals(["wall_clock", "tokens", "none"]),
  /** The budget and the child that a `ChildSessionBudgetFailure` refused. */
  maxChildren: Schema.Int,
  attemptedChildren: Schema.Int,
  /** The CI fix run that continues the work, or `none`. */
  fixRunState: Schema.Union([RunStateTag, Schema.Literal("none")]),
  /** The first 8 characters of the fix run's ID. */
  fixRunShortId: Schema.String,
  ...labelFields,
  /** Inline refusals rendered with the same catalog entry as deferred refusals. */
  effectErrors: Schema.String,
});

const fixRunPart =
  "{fixRunState, select, none {} Succeeded {Fix run {fixRunShortId} finished the work. } HandedOff {Fix run {fixRunShortId} handed the work to another fix run. } Failed {Fix run {fixRunShortId} failed too. } other {Fix run {fixRunShortId} continues the work. }}";
const momentPart = (field: "labelMoment" | "moment") =>
  `{${field}, select, start {when the attempt started} question {after the question} blocked {after the blocker} ci_green {when CI passed} failed {when the run failed} succeeded {when the run succeeded} canceled {when the run was canceled} handed_off {when the fix run took over} other {for the run's outcome}}`;
const labelPart = `{labelChange, select, none {} other {usine couldn't {labelChange, select, remove {remove {labelsRemoved}} add {add {labelsAdded}} other {remove {labelsRemoved} and add {labelsAdded}}} ${momentPart("labelMoment")}: {labelError}. }}`;

const PluginFailureData = Schema.Struct({ plugin: Schema.String, reason: Schema.String });

/** The data of each core need's code. */
export const needData = {
  "run.failed": RunFailureData,
  "run.question": RunFailureData,
  "run.blocked": RunFailureData,
  "run.background_wait": Schema.Struct({
    loop: Schema.String,
    work: Schema.String,
  }),
  "run.approval_needed": Schema.Struct({
    loop: Schema.String,
    repository: Schema.String,
    runId: Schema.String,
    item: Schema.NullOr(Schema.String),
    /**
     * What the sentence shows: what asks for the approval, or for a run without a saved decision,
     * the item's title or neither. `label` is a label that `actor` added, and `unknown_actor` one
     * that an unknown account added.
     */
    shown: Schema.Literals([
      "label",
      "unknown_actor",
      "condition",
      "loop",
      "identity",
      "condition_error",
      "item",
      "none",
    ]),
    /** The label whose history the loop's condition reads, or empty. */
    label: Schema.String,
    /** The login of the account that added the label, or empty. */
    actor: Schema.String,
    /** The item's title when `shown` is `item`, or `-`. */
    text: Schema.NonEmptyString,
  }),
  "run.cycle_budget_exhausted": Schema.Struct({
    itemLabel: Schema.String,
    repository: Schema.String,
    completedCycles: Schema.Int,
    counts: Schema.Array(
      Schema.Struct({
        loop: Schema.String,
        admitted: Schema.Int,
        refunded: Schema.optionalKey(Schema.Int),
      }),
    ),
    /** `loop: runs` for each loop, separated by semicolons. */
    runsByLoop: Schema.String,
  }),
  "code_host.access_check_failed": Schema.Struct({
    failures: Schema.Int,
    since: Schema.String,
    /** The last check's failure, without a final period. */
    message: Schema.String,
    errorTag: Schema.String,
  }),
  "code_host.token_unavailable": Schema.Struct({
    message: Schema.NonEmptyString,
    since: Schema.String,
  }),
  "code_host.check_runs_withheld": Schema.Struct({
    loop: Schema.String,
    check: Schema.String,
    reason: Schema.Literals(["withheld", "personal_identity"]),
    login: Schema.String,
  }),
  "supervisor.permission_requested": Schema.Struct({
    summary: Schema.NonEmptyString,
    target: Schema.NonEmptyString,
  }),
  "usine.upgrade_deferring_runs": Schema.Struct({
    target: Schema.String,
    since: Schema.String,
    deferredRuns: Schema.Int,
  }),
  "usine.provider_at_capacity": Schema.Struct({
    harness: Schema.String,
    harnessLabel: Schema.String,
    model: Schema.String,
    /** Where the capacity is: on a worker, or through a gateway. */
    holder: Schema.Literals(["worker", "gateway"]),
    /** The worker's name or the gateway's destination. */
    place: Schema.String,
    message: Schema.String,
    since: Schema.String,
    nextTryAt: Schema.String,
    waitingRuns: Schema.Int,
  }),
  "usine.pool_limit": Schema.Struct({
    pool: Schema.String,
    label: Schema.String,
    /** The login of the pool's account, or `""` when usine can't read it. */
    login: Schema.String,
    /** Whether usine read the login of the pool's account. */
    signedIn: Schema.Boolean,
    window: Schema.Literals(["primary", "secondary"]),
    usedPercent: Schema.Int,
    resetsAt: Schema.String,
  }),
  "usine.effect_expansion_failed": Schema.Struct({
    moment: Schema.Literals(EFFECT_MOMENTS),
    message: Schema.NonEmptyString,
  }),
  "usine.effect_failed": Schema.Struct({
    ...labelFields,
    effect: Schema.String,
    moment: Schema.Literals(EFFECT_MOMENTS),
    message: Schema.String,
  }),
  "usine.board_item_unavailable": Schema.Struct({
    repository: Schema.String,
    itemKey: Schema.String,
    message: Schema.NonEmptyString,
  }),
  "usine.config_file_not_loaded": Schema.Struct({
    kind: Schema.Literals(["loop", "agent"]),
    file: Schema.String,
    /** Why the file didn't load, without a final period. */
    message: Schema.String,
  }),
  "usine.worker_quota_reached": Schema.Struct({ worker: Schema.String, message: Schema.String }),
  "usine.worker_paused": Schema.Struct({ worker: Schema.String }),
  "usine.worker_gateway_outdated": Schema.Struct({
    worker: Schema.String,
    message: Schema.String,
  }),
  "usine.worker_preflight_failed": Schema.Struct({
    worker: Schema.String,
    message: Schema.String,
  }),
  "usine.worker_unconfigured": Schema.Struct({
    worker: Schema.String,
    attempts: Schema.Int,
    running: Schema.Int,
  }),
  "usine.worker_unresponsive": Schema.Struct({
    worker: Schema.String,
    lastAnsweredAt: Schema.String,
    attempts: Schema.Int,
  }),
  "usine.stop_unconfirmed": Schema.Struct({
    loop: Schema.String,
    repository: Schema.String,
    runId: Schema.String,
    attemptNumber: Schema.Int,
    worker: Schema.String,
  }),
  "usine.loop_evaluation_failed": Schema.Struct({
    loop: Schema.String,
    repository: Schema.String,
    item: Schema.String,
    stream: Schema.String,
    streamLabel: Schema.String,
    stage: LoopEvaluationStage,
    part: Schema.String,
    reference: Schema.String,
    expression: Schema.NullOr(Schema.String),
    errorTag: Schema.String,
    error: Schema.String,
  }),
  "usine.plugin_failed": Schema.Struct({ ...PluginFailureData.fields, retrySeconds: Schema.Int }),
  "usine.plugin_refused": PluginFailureData,
  "usine.ci_reconcile_failed": Schema.Struct({
    repository: Schema.String,
    errorTag: Schema.String,
    message: Schema.String,
    status: Schema.NullOr(Schema.Int),
  }),
  "usine.ci_reconcile_died": Schema.Struct({ reason: Schema.String }),
  "usine.plugin_service_undeclared": Schema.Struct({
    plugin: Schema.String,
    service: Schema.String,
  }),
  "plugin.factory_event_skipped": Schema.Struct({
    plugin: Schema.String,
    kind: Schema.String,
    sequence: Schema.Int,
  }),
  "usine.plugin_handler_failed": Schema.Struct({
    ...PluginFailureData.fields,
    handler: Schema.String,
  }),
  "plugin.settings_check_failed": Schema.Struct({
    plugin: Schema.String,
    reason: Schema.Literals(["timeout", "failed", "invalid"]),
    detail: Schema.String,
  }),
  "usine.plugin_not_loaded": Schema.Struct({ ...PluginFailureData.fields, package: Schema.String }),
  "usine.plugin_through_adapter": Schema.Struct({
    plugin: Schema.String,
    level: Schema.String,
    adapter: Schema.String,
  }),
  "usine.plugin_preflight_failed": Schema.Struct({
    plugin: Schema.String,
    findings: Schema.String,
    retrySeconds: Schema.Int,
  }),
  "usine.plugin_preflight_degraded": Schema.Struct({
    plugin: Schema.String,
    findings: Schema.String,
  }),
};

/** A code of a notice that the core writes: a need, or a failure that it reports about a plugin. */
export type NeedCode = keyof typeof needData;

/** The catalog entries of the core's needs and plugin failures, one per code. */
export const needEntries: {
  readonly [Code in NeedCode]: MessageEntry<(typeof needData)[Code]["Type"]>;
} = entries(needData, {
  "run.failed": {
    title:
      "{failure, select, ConfigurationFailure {{loop}: {harnessLabel} refused agent {agent}} GitHubPushFailure {{loop}: github refused push} InfraFailure {{loop}: infrastructure failure} ProviderCapacityFailure {{loop}: provider at capacity} DefectFailure {{loop}: executor defect} AgentFailure {{loop}: agent failure} MissingLabelsFailure {{loop}: labels not applied} RunawayFailure {{loop}: runaway guard} ChildSessionBudgetFailure {{loop}: child session budget exhausted} other {{loop}: failed}}",
    template: `${fixRunPart}${labelPart}{effectErrors}{failure, select, ConfigurationFailure {Agent {agent} ({harnessLabel} · {model}): {detail} Edit agent {agent} and select Retry with current agent, or update {harnessLabel} on the worker and select Retry. Until then, or until you mark it resolved, the loop opens no run for the item.} RunawayFailure {{ceiling, select, wall_clock {Time limit reached: settings.max_attempt_minutes.} other {Token limit reached: settings.max_attempt_tokens.}}} ChildSessionBudgetFailure {Child session budget of {maxChildren} used; child {attemptedChildren} did not start.} other {{detail}}}`,
  },
  "run.question": {
    title: "Question from {loop}",
    template: `${fixRunPart}${labelPart}{effectErrors}{detail}`,
  },
  "run.blocked": {
    title: "{loop}: blocked",
    template: `${fixRunPart}${labelPart}{effectErrors}{detail}`,
  },
  "run.background_wait": {
    title: "{loop} is waiting for background work",
    template: "The session has answered. Returning the answer stops the remaining work. {work}",
  },
  "run.approval_needed": {
    title: "{loop}: approval needed",
    template:
      "{shown, select, label {{label} added by {actor}} unknown_actor {{label} added by an unknown account} condition {Condition met} loop {Always asks} identity {Personal GitHub identity} condition_error {Condition can't be evaluated} item {{text}} other {Open the run for the task text}}",
  },
  "run.cycle_budget_exhausted": {
    title: "Cycle budget exhausted on {itemLabel}",
    template:
      "{completedCycles, plural, one {# completed round} other {# completed rounds}}. {runsByLoop}",
  },
  "code_host.access_check_failed": {
    title: "GitHub access checks failing",
    template:
      "The last {failures} checks of the GitHub App's access failed: {message}. usine keeps checking; until a check succeeds, the GitHub access entries can be out of date.",
  },
  "code_host.token_unavailable": {
    title: "GitHub token unavailable",
    template: "{message}",
  },
  "code_host.check_runs_withheld": {
    title: "Loop {loop} can't post its check run",
    template:
      "{reason, select, personal_identity {GitHub lets only GitHub Apps create check runs, so usine posts no {check} check run while it acts as {login}. Runs of this loop still succeed.} other {The GitHub App installation withholds checks: write, so usine posts no {check} check run. Its runs still succeed. Grant Checks: Read and write in the GitHub App settings, then approve the change on the installation.}}",
  },
  "supervisor.permission_requested": {
    title: "{summary}",
    template: "The supervisor needs permission to act on {target}.",
  },
  "usine.upgrade_deferring_runs": {
    title: "Upgrade to {target} is deferring runs",
    template:
      "{deferredRuns, plural, one {# run waits} other {# runs wait}} for the upgrade restart. Cancel the pending upgrade in Settings to resume attempts.",
  },
  "usine.provider_at_capacity": {
    title:
      "{harnessLabel} {model} {holder, select, gateway {through gateway {place}} other {on {place}}}: at capacity",
    template:
      "{waitingRuns, plural, one {# run waits} other {# runs wait}} without failing; retry a run to try now. {message}",
  },
  "usine.pool_limit": {
    title: "{label}: rate window at {usedPercent}%",
    template: "{signedIn, select, true {{login}} other {Login unavailable}} · {window} window",
  },
  "usine.effect_expansion_failed": {
    title: "Loop effects skipped",
    template: `usine couldn't prepare the loop's effects ${momentPart("moment")}. {message}`,
  },
  "usine.effect_failed": {
    title: "{labelChange, select, none {{effect} failed} other {Label change failed}}",
    template: `{labelChange, select, none {usine couldn't apply {effect} ${momentPart("moment")}. {message}} other {${labelPart}}}`,
  },
  "usine.board_item_unavailable": {
    title: "Item not shown on the board",
    template: "{message}",
  },
  "usine.config_file_not_loaded": {
    title: "{kind, select, loop {Loop file not loaded} other {Agent file not loaded}}",
    template: "{file}: {message}. Fix the file, then reload the configuration.",
  },
  "usine.worker_quota_reached": {
    title: "{worker}: cloud quota reached",
    template:
      "{message} Request a limit increase in the provider console, choose a smaller server_type (size on Boat), or free capacity. Machine creation retries automatically.",
  },
  "usine.worker_paused": {
    title: "{worker}: paused",
    template:
      "This worker takes no new attempts while paused. Running attempts finish. Clear Paused in Instance > Workers to resume it.",
  },
  "usine.worker_gateway_outdated": {
    title: "{worker}: gateway upgrade needed",
    template: "{message} Attempts on this worker keep running meanwhile.",
  },
  "usine.worker_preflight_failed": {
    title: "{worker}: preflight failed",
    template: "{message} This worker takes no new attempts while preflight retries automatically.",
  },
  "usine.worker_unconfigured": {
    title: "Worker not configured",
    template:
      "{running, plural, =0 {{worker} is not in Instance > Workers. Startup does not reconcile the {attempts, plural, one {# recorded attempt} other {# recorded attempts}} on it. Add the worker back and restart usine up, or discard the leftovers.} one {{worker} is not in Instance > Workers. # attempt still running on it. Discard the leftovers after they end.} other {{worker} is not in Instance > Workers. # attempts still running on it. Discard the leftovers after they end.}}",
  },
  "usine.worker_unresponsive": {
    title: "{worker}: worker not responding",
    template:
      "{attempts, plural, one {# attempt is} other {# attempts are}} still running. Check the worker or open an affected run.",
  },
  "usine.stop_unconfirmed": {
    title: "{loop}: parent task not stopped",
    template:
      "Attempt {attemptNumber} still ending on {worker}, using one slot. No new attempt on this item until it stops. Stop retried every few minutes.",
  },
  "usine.loop_evaluation_failed": {
    title: "Loop evaluation failed",
    template: 'Loop "{loop}": {part} failed on {streamLabel} {reference}: {error}',
  },
  "usine.plugin_failed": {
    title: "Plugin {plugin} stopped",
    template:
      "The {plugin} plugin stopped: {reason}. usine starts it again in {retrySeconds, plural, one {# second} other {# seconds}}.",
  },
  "usine.ci_reconcile_failed": {
    title: "CI of {repository} not read",
    template:
      "usine couldn't read CI of the pull requests that wait for it in {repository}: {message}",
  },
  "usine.ci_reconcile_died": {
    title: "CI reconcile failed",
    template: "usine's CI reconcile failed unexpectedly: {reason}. The next reconcile tries again.",
  },
  "usine.plugin_refused": {
    title: "Plugin {plugin} not started",
    template: "The {plugin} plugin isn't started: {reason}.",
  },
  "usine.plugin_service_undeclared": {
    title: "Plugin {plugin} uses an undeclared service",
    template:
      "The layer of the {plugin} plugin needs the host service {service}, which its manifest doesn't list in uses. The plugin isn't started.",
  },
  "plugin.factory_event_skipped": {
    title: "Plugin {plugin} skipped event {sequence}",
    template: "Delivery of {kind} event {sequence} to {plugin} failed six times.",
  },
  "usine.plugin_handler_failed": {
    title: "Plugin {plugin}: {handler} failed",
    template: "The {handler} handler of the {plugin} plugin failed: {reason}.",
  },
  "plugin.settings_check_failed": {
    title: "Plugin {plugin}: settings not checked",
    template: "The settings check of the {plugin} plugin has no result ({reason}): {detail}.",
  },
  "usine.plugin_not_loaded": {
    title: "Plugin {plugin} not loaded",
    template:
      "The {plugin} plugin, from {package}, isn't loaded: {reason}. usine runs without it; fix the package or its entry under plugins, then restart usine up.",
  },
  "usine.plugin_through_adapter": {
    title: "Plugin {plugin} needs an update",
    template:
      "The {plugin} plugin is written for the plugin contract {level}, which usine serves through its adapter for {adapter}. Install a version of the plugin for the current contract.",
  },
  "usine.plugin_preflight_failed": {
    title: "Plugin {plugin}: preflight failed",
    template:
      "The {plugin} plugin isn't started: {findings}. usine checks it again in {retrySeconds, plural, one {# second} other {# seconds}}.",
  },
  "usine.plugin_preflight_degraded": {
    title: "Plugin {plugin}: preflight found problems",
    template: "The {plugin} plugin runs, and its preflight found: {findings}.",
  },
});
