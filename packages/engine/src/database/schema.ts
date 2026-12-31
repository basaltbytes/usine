import { ActivityCategory, type ActivityActor, type ActivityEvent } from "@usine/core/activity";
import { FACTORY_EVENT_KINDS } from "@usine/core/factory-event";
import {
  EFFECT_MOMENTS,
  EffectFailureState,
  type EffectName,
  type EffectKey,
  EffectOrigin,
} from "@usine/core/effect";
import {
  CHECK_RUN_STATES,
  type CheckRunId,
  type CheckRunName,
  type CheckRunState,
} from "@usine/core/check-run";
import type { Schema } from "effect";
import { jsonExtract, jsonValid } from "./dialect.ts";
import { AttentionRevision } from "../attention/model.ts";
import type { BillingPool } from "@usine/core/agent/pool";
import type { AgentSessionId, TokenCount } from "@usine/core/agent/session";
import { ModelId } from "@usine/core/agent/brain";
import { AgentName } from "@usine/core/agent";
import { AttemptNumber, AttemptTask, AttemptId } from "@usine/core/attempt";
import * as AttemptChannel from "@usine/core/attempt/channel";
import { DedupKey, EventId } from "@usine/core/event";
import type { PluginName, StreamName } from "@usine/core/plugin";
import { type IssueNumber, ItemKey } from "@usine/core/item";
import { CycleLimit, CycleBudgetAskId } from "@usine/core/cycle-budget";
import {
  LoopName,
  APPROVAL_REQUIREMENTS,
  type ApprovalRequirement,
  type OutcomeName,
  ITEM_MODES,
  LOOP_PERMISSIONS,
  type LoopPermissions,
} from "@usine/core/loop";
import { OperatorActor } from "@usine/core/operator";
import { CommitSha, RepositoryName, RepositoryRevision } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { APPROVAL_CHANNELS, type ApprovalChannel } from "@usine/core/run/approval";
import { StepName } from "@usine/core/step";
import { type TargetWorkers, WorkerKind, WorkerName } from "@usine/core/worker";
import { sql } from "drizzle-orm";
import {
  blob,
  check,
  foreignKey,
  index,
  integer,
  primaryKey,
  snakeCase,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import {
  CYCLE_BUDGET_ASK_CLOSE_REASONS,
  type CycleBudgetAskCloseReason,
} from "../cycle-budget/model.ts";
import { IGNORED_REASONS, type IgnoreReason } from "@usine/core/run/submission";

export const events = snakeCase.table(
  "usine_events",
  {
    eventId: text().$type<EventId>().primaryKey(),
    dedupKey: text().$type<DedupKey>().notNull().unique(),
    payloadJson: text({ mode: "json" }).$type<unknown>().notNull(),
    receivedAt: text().notNull(),
  },
  (table) => [check("usine_events_payload_json_valid", jsonValid(table.payloadJson))],
);

export const factoryEvents = snakeCase.table(
  "usine_factory_events",
  {
    sequence: integer().primaryKey({ autoIncrement: true }),
    kind: text({ enum: FACTORY_EVENT_KINDS }).notNull(),
    subjectKey: text().notNull(),
    depth: integer().notNull(),
    baseline: integer({ mode: "boolean" }).notNull().default(false),
    payloadJson: text({ mode: "json" }).$type<Schema.JsonObject>().notNull(),
    recordedAt: text().notNull(),
  },
  (table) => [
    uniqueIndex("usine_factory_events_subject").on(table.kind, table.subjectKey),
    check("factory_event_depth", sql`${table.depth} >= 1`),
    check("factory_event_kind", sql`${table.kind} in ('run.closed','need.opened','need.closed')`),
    check("factory_event_baseline", sql`${table.baseline} in (0,1)`),
    check("factory_event_payload", jsonValid(table.payloadJson)),
  ],
);

export const triggerEvents = snakeCase.table(
  "usine_trigger_events",
  {
    eventId: text()
      .$type<EventId>()
      .primaryKey()
      .references(() => events.eventId),
    factoryDepth: integer().notNull().default(0),
    subjectJson: text({ mode: "json" }).$type<Schema.Json>(),
    itemKey: text().$type<ItemKey>().notNull(),
    loopName: text().$type<LoopName>().notNull(),
    stepName: text().$type<StepName>().notNull(),
    approval: text({ enum: APPROVAL_REQUIREMENTS }).$type<ApprovalRequirement>().notNull(),
    approvalDecisionJson: text({ mode: "json" }).$type<Schema.Json>(),
    // The name of the Board lane the Item was in at submission, or null when no lane matched and
    // for older Events.
    lane: text(),
    ciPolicyJson: text({ mode: "json" }).$type<Schema.Json>(),
    // The generated CI instructions that end `task`, or null without a CI policy and for older
    // Events.
    ciInstructions: text(),
    ciFailureHead: text(),
    ciRefundJson: text({ mode: "json" }).$type<unknown>(),
    ciOnGreenJson: text({ mode: "json" }).$type<Schema.Json>().notNull().default([]),
    // The Loop whose label changes the source CI wait of a CI fix lacked, and why, or null.
    ciInheritedMissingLabelsJson: text({ mode: "json" }).$type<Schema.Json>(),
    // The outcome list generated from the Loop's outcomes that ends `task`, before any CI
    // instructions, or null when the Loop declares fewer than two outcomes and no CI policy, and
    // for older Events.
    outcomeInstructions: text(),
    effectInstructions: text(),
    // The name of the check run that usine posts on the pull request's head for the Run, from the
    // Loop at match time, or null.
    checkName: text().$type<CheckRunName>(),
    itemMode: text({ enum: ITEM_MODES }),
    // The Loop's permissions at match time, used by every Attempt of the Run.
    permissions: text({ enum: LOOP_PERMISSIONS })
      .$type<LoopPermissions>()
      .notNull()
      .default("write"),
    // The Workers that the Loop targeted, or null when it targeted none and for older Events.
    loopWorkersJson: text({ mode: "json" }).$type<TargetWorkers>(),
    cycleLimit: integer().$type<CycleLimit>(),
    // The Item's cycle generation, read before fetching the trigger input.
    cycleGeneration: integer().notNull().default(0),
    // The submitted execution context. A queued Event is claimed from these columns; execution
    // reads the Run's copy. Claiming a queued Event rewrites its Agent, with the Loop settings
    // above, when its trigger recheck returns the Loop's current settings.
    repository: text().$type<RepositoryName>().notNull(),
    revision: text().$type<RepositoryRevision>().notNull(),
    task: text().$type<AttemptTask>().notNull(),
    agentJson: text({ mode: "json" }).$type<unknown>().notNull(),
    // Earlier versions, which configured a parent model, wrote it; usine doesn't read it.
    parentModel: text().$type<ModelId>(),
    // The Event that this one reopens after its Run was canceled (#267).
    reopensEventId: text()
      .$type<EventId>()
      .references(() => events.eventId),
    reopening: integer().notNull().default(0),
  },
  (table) => [
    check("usine_trigger_events_approval", sql`${table.approval} in ('none', 'required')`),
    check(
      "usine_trigger_events_cycle_limit",
      sql`${table.cycleLimit} is null or ${table.cycleLimit} >= 1`,
    ),
    check("usine_trigger_events_agent_json_valid", jsonValid(table.agentJson)),
    index("usine_trigger_events_item").on(table.loopName, table.itemKey),
    index("usine_trigger_events_item_history").on(table.itemKey),
    uniqueIndex("usine_trigger_event_reopening").on(table.reopensEventId, table.reopening),
  ],
);

/**
 * The Event a trigger last submitted for each Loop and Item, or `null` after a non-matching
 * sighting. After an Attempt stops with a question or blocker, `suppressedByRunId` is its Run and
 * `suppressedEventId` is the Item's state after the stop, which opens no Run (#241, #341).
 */
export const loopItems = snakeCase.table(
  "usine_loop_items",
  {
    loopName: text().$type<LoopName>().notNull(),
    itemKey: text().$type<ItemKey>().notNull(),
    observedEventId: text()
      .$type<EventId>()
      .references(() => events.eventId),
    suppressedByRunId: text()
      .$type<RunId>()
      .references(() => runs.runId),
    suppressedEventId: text()
      .$type<EventId>()
      .references(() => events.eventId),
  },
  (table) => [primaryKey({ columns: [table.loopName, table.itemKey] })],
);

export const itemCycleBudgets = snakeCase.table(
  "usine_item_cycle_budgets",
  {
    itemKey: text().$type<ItemKey>().primaryKey(),
    source: text().$type<PluginName>().notNull(),
    generation: integer().notNull().default(0),
    askJson: text({ mode: "json" }).$type<unknown>(),
    resetPending: integer({ mode: "boolean" }).notNull().default(false),
    // Whether a CI reconcile admitted the CI fixes of the pending reset; polling acknowledges a
    // reset only after one has.
    resetCiSeen: integer({ mode: "boolean" }).notNull().default(false),
  },
  (table) => [
    check("usine_item_cycle_generation", sql`${table.generation} >= 0`),
    check(
      "usine_item_cycle_ask_json",
      sql`${table.askJson} is null or ${jsonValid(table.askJson)}`,
    ),
  ],
);

export const cycleReservations = snakeCase.table(
  "usine_cycle_reservations",
  {
    runId: text()
      .$type<RunId>()
      .primaryKey()
      .references(() => runs.runId),
    itemKey: text()
      .$type<ItemKey>()
      .notNull()
      .references(() => itemCycleBudgets.itemKey),
    generation: integer().notNull(),
    loop: text().$type<LoopName>().notNull(),
    refundJson: text({ mode: "json" }).$type<unknown>(),
    // The size of the pull request when the Run opened, or null for an Item that isn't a pull
    // request, a source that reports no size, and older Runs.
    sizeJson: text({ mode: "json" }).$type<unknown>(),
  },
  (table) => [
    index("usine_cycle_reservations_item").on(table.itemKey, table.generation, table.loop),
    check("usine_cycle_reservations_generation", sql`${table.generation} >= 0`),
  ],
);

export const cycleResets = snakeCase.table("usine_cycle_resets", {
  askId: text().$type<CycleBudgetAskId>().primaryKey(),
  eventId: text()
    .$type<EventId>()
    .notNull()
    .unique()
    .references(() => events.eventId),
  itemKey: text()
    .$type<ItemKey>()
    .notNull()
    .references(() => itemCycleBudgets.itemKey),
});

/** Asks closed without a reset; the Item keeps its generation and reservations. */
export const cycleAskClosures = snakeCase.table(
  "usine_cycle_ask_closures",
  {
    askId: text().$type<CycleBudgetAskId>().primaryKey(),
    itemKey: text()
      .$type<ItemKey>()
      .notNull()
      .references(() => itemCycleBudgets.itemKey),
    reason: text({ enum: CYCLE_BUDGET_ASK_CLOSE_REASONS })
      .$type<CycleBudgetAskCloseReason>()
      .notNull(),
    askJson: text({ mode: "json" }).$type<unknown>().notNull(),
    closedAt: text().notNull(),
  },
  (table) => [
    check("usine_cycle_ask_closures_reason", sql`${table.reason} in ('ItemClosed')`),
    check("usine_cycle_ask_closures_ask_json", jsonValid(table.askJson)),
  ],
);

export const runs = snakeCase.table(
  "usine_runs",
  {
    runId: text().$type<RunId>().primaryKey(),
    eventId: text()
      .$type<EventId>()
      .notNull()
      .unique()
      .references(() => triggerEvents.eventId),
    loopName: text().$type<LoopName>().notNull(),
    stateJson: text({ mode: "json" }).$type<unknown>().notNull(),
    resolvedFailureAttemptId: text().$type<AttemptId>(),
    openedAt: text().notNull(),
    /**
     * The time the Run last closed, or `null` while open; a retry clears it. Older closed Runs
     * have their last Attempt's end time.
     */
    closedAt: text(),
    // The Run's effective context, copied from the claiming submission. Edit-and-retry updates
    // these columns; the Event's columns never change.
    repository: text().$type<RepositoryName>().notNull(),
    revision: text().$type<RepositoryRevision>().notNull(),
    task: text().$type<AttemptTask>().notNull(),
    agentJson: text({ mode: "json" }).$type<unknown>().notNull(),
    // Earlier versions, which configured a parent model, wrote it; usine doesn't read it.
    parentModel: text().$type<ModelId>(),
    /** The operator retry for the Run's next Attempt; cleared when that Attempt starts. */
    nextStartJson: text({ mode: "json" }).$type<unknown>(),
  },
  (table) => [
    index("usine_runs_state_opened").on(
      jsonExtract(table.stateJson, "$._tag"),
      table.openedAt,
      table.runId,
    ),
    index("usine_runs_closed").on(table.closedAt, table.runId),
    index("usine_runs_closed_opened").on(
      sql`${table.closedAt} is not null`,
      table.openedAt,
      table.runId,
    ),
    index("usine_runs_fix_run").on(
      sql`cast(${jsonExtract(table.stateJson, "$.fixRunId")} as text)`,
    ),
    check("usine_runs_state_json_valid", jsonValid(table.stateJson)),
    check("usine_runs_agent_json_valid", jsonValid(table.agentJson)),
  ],
);

export const ciRerunWatches = snakeCase.table(
  "usine_ci_rerun_watches",
  {
    runId: text()
      .$type<RunId>()
      .primaryKey()
      .references(() => runs.runId),
    attemptId: text().$type<AttemptId>().notNull(),
    deadline: integer().notNull(),
  },
  (table) => [index("usine_ci_rerun_watches_deadline").on(table.deadline)],
);

export const steps = snakeCase.table(
  "usine_steps",
  {
    runId: text()
      .$type<RunId>()
      .notNull()
      .references(() => runs.runId),
    stepName: text().$type<StepName>().notNull(),
    result: text({ mode: "json" }).$type<unknown>(),
  },
  (table) => [
    primaryKey({ columns: [table.runId, table.stepName] }),
    check(
      "usine_steps_result_json_valid",
      sql`${table.result} is null or ${jsonValid(table.result)}`,
    ),
  ],
);

export const attempts = snakeCase.table(
  "usine_attempts",
  {
    attemptId: text().$type<AttemptId>().primaryKey(),
    toolCalls: integer().notNull().default(0),
    runId: text().$type<RunId>().notNull(),
    stepName: text().$type<StepName>().notNull(),
    workerName: text().$type<WorkerName>().notNull(),
    /** The Worker's kind when the Attempt started; `null` for older Attempts. */
    workerKind: text().$type<WorkerKind>(),
    attemptNumber: integer({ mode: "number" }).$type<AttemptNumber>().notNull(),
    brainJson: text({ mode: "json" }).$type<unknown>().notNull(),
    task: text().$type<AttemptTask>().notNull(),
    agent: text().$type<AgentName>().notNull(),
    operatorIntervened: integer({ mode: "boolean" }).notNull().default(false),
    parentModel: text().$type<ModelId>(),
    startedAt: text().notNull(),
    outcomeJson: text({ mode: "json" }).$type<unknown>(),
    resultJson: text({ mode: "json" }).$type<unknown>(),
    /** The time the outcome was recorded; `null` while running and for older Attempts. */
    endedAt: text(),
    salvageJson: text({ mode: "json" }).$type<unknown>(),
    /** The time the operator discarded the Attempt's leftovers on a removed Worker; startup reconciliation then skips it. */
    leftoversDiscardedAt: text(),
    /** The reason the Attempt started; `null` for older Attempts. */
    startJson: text({ mode: "json" }).$type<unknown>(),
    failureResolutionJson: text({ mode: "json" }).$type<unknown>(),
    /** The last time an orchestrator restart reattached the Attempt, or `null`. */
    reattachedAt: text(),
    /** The comments and reviews posted by an unsuccessful Attempt, or `null` if none were recorded. */
    commentsJson: text({ mode: "json" }).$type<unknown>(),
    /**
     * The processes the kernel killed for memory in each of the Attempt's containers that had
     * kills, by container ID, or `null` if none.
     */
    outOfMemoryJson: text({ mode: "json" }).$type<unknown>(),
  },
  (table) => [
    check("usine_attempts_number", sql`${table.attemptNumber} >= 1`),
    check("usine_attempts_brain_json_valid", jsonValid(table.brainJson)),
    check(
      "usine_attempts_outcome_json_valid",
      sql`${table.outcomeJson} is null or ${jsonValid(table.outcomeJson)}`,
    ),
    check(
      "usine_attempts_salvage_json_valid",
      sql`${table.salvageJson} is null or ${jsonValid(table.salvageJson)}`,
    ),
    index("usine_attempts_run_number").on(table.runId, table.attemptNumber),
    uniqueIndex("usine_attempt_number").on(table.runId, table.stepName, table.attemptNumber),
    uniqueIndex("usine_one_in_flight_attempt")
      .on(table.runId)
      .where(sql`${table.outcomeJson} is null`),
    foreignKey({
      columns: [table.runId, table.stepName],
      foreignColumns: [steps.runId, steps.stepName],
    }),
  ],
);

export const attemptTranscripts = snakeCase.table(
  "usine_attempt_transcripts",
  {
    sequence: integer({ mode: "number" }).primaryKey({ autoIncrement: true }),
    attemptId: text()
      .$type<AttemptId>()
      .notNull()
      .references(() => attempts.attemptId),
    direction: text({ enum: AttemptChannel.DIRECTIONS }).notNull(),
    channelSequence: integer({ mode: "number" }).$type<AttemptChannel.Sequence>().notNull(),
    envelope: text({ mode: "json" }).$type<unknown>().notNull(),
    receivedAt: text().notNull(),
    payloadTag: text().generatedAlwaysAs(jsonExtract(sql`envelope`, "$.payload._tag"), {
      mode: "virtual",
    }),
    eventTag: text().generatedAlwaysAs(jsonExtract(sql`envelope`, "$.payload.event._tag"), {
      mode: "virtual",
    }),
    sessionId: text().generatedAlwaysAs(
      sql`coalesce(${jsonExtract(sql`envelope`, "$.payload.event.session.id")}, ${jsonExtract(sql`envelope`, "$.payload.intervention.target.sessionId")})`,
      { mode: "virtual" },
    ),
  },
  (table) => [
    check(
      "usine_attempt_transcripts_direction",
      sql`${table.direction} in ('inbound', 'outbound')`,
    ),
    check("usine_attempt_transcripts_sequence", sql`${table.channelSequence} >= 1`),
    check("usine_attempt_transcripts_envelope_json_valid", jsonValid(table.envelope)),
    uniqueIndex("usine_attempt_transcript_envelope").on(
      table.attemptId,
      table.direction,
      table.channelSequence,
    ),
    index("usine_attempt_transcript_tail").on(table.attemptId, table.sequence),
    index("usine_attempt_transcript_kind").on(
      table.attemptId,
      table.payloadTag,
      table.eventTag,
      table.sequence,
    ),
  ],
);

/** Compressed transcript rows, in append order, with at most 500 rows per segment. */
export const transcriptSegments = snakeCase.table(
  "usine_attempt_transcript_segments",
  {
    attemptId: text()
      .$type<AttemptId>()
      .notNull()
      .references(() => attempts.attemptId),
    firstSequence: integer().notNull(),
    lastSequence: integer().notNull(),
    rows: integer().notNull(),
    rawBytes: integer().notNull(),
    codec: text({ enum: ["brotli"] }).notNull(),
    body: blob({ mode: "buffer" }).$type<Uint8Array>().notNull(),
  },
  (table) => [primaryKey({ columns: [table.attemptId, table.firstSequence] })],
);

/** Direction high-water marks retain deduplication after hot rows are removed. */
export const transcriptSeals = snakeCase.table("usine_attempt_transcript_seals", {
  attemptId: text()
    .$type<AttemptId>()
    .primaryKey()
    .references(() => attempts.attemptId),
  sealedAt: text().notNull(),
  lastInboundSequence: integer(),
  lastOutboundSequence: integer(),
  lastReceivedAt: text().notNull(),
});

/** The highest token report of each attempt session, copied from its transcript row. */
export const sessionUsage = snakeCase.table(
  "usine_session_usage",
  {
    attemptId: text()
      .$type<AttemptId>()
      .notNull()
      .references(() => attempts.attemptId),
    sessionId: text().$type<AgentSessionId>().notNull(),
    totalTokens: integer().$type<TokenCount>().notNull(),
    sequence: integer().notNull(),
    receivedAt: text().notNull(),
    envelope: text({ mode: "json" }).$type<unknown>().notNull(),
  },
  (table) => [primaryKey({ columns: [table.attemptId, table.sessionId] })],
);

/** The latest observed rate-limit windows for each billing pool. */
export const poolRateLimits = snakeCase.table("usine_pool_rate_limits", {
  pool: text().$type<BillingPool>().primaryKey(),
  sequence: integer().notNull(),
  attemptId: text().$type<AttemptId>().notNull(),
  receivedAt: text().notNull(),
  envelope: text({ mode: "json" }).$type<unknown>().notNull(),
});

/**
 * The approval Event each approved Run consumed, with its source. Older rows have no `channel`
 * or `approver`; a UI approval without a configured operator login has no `approver`.
 */
export const approvals = snakeCase.table(
  "usine_approvals",
  {
    runId: text()
      .$type<RunId>()
      .primaryKey()
      .references(() => runs.runId),
    eventId: text()
      .$type<EventId>()
      .notNull()
      .unique()
      .references(() => events.eventId),
    channel: text({ enum: APPROVAL_CHANNELS }).$type<ApprovalChannel>(),
    approver: text().$type<OperatorActor>(),
  },
  (table) => [
    check(
      "usine_approvals_source",
      sql`(${table.channel} is null and ${table.approver} is null) or ${table.channel} = 'ui'`,
    ),
  ],
);

/**
 * The Events recorded by running a closed Run again (#152), with the original Run and the
 * requesting login, which is `null` if `usine.yaml` sets no operator login.
 */
export const runAgainEvents = snakeCase.table("usine_run_again_events", {
  eventId: text()
    .$type<EventId>()
    .primaryKey()
    .references(() => triggerEvents.eventId),
  fromRunId: text()
    .$type<RunId>()
    .notNull()
    .references(() => runs.runId),
  requestedBy: text().$type<OperatorActor>(),
});

export const ignoredEvents = snakeCase.table(
  "usine_ignored_events",
  {
    eventId: text()
      .$type<EventId>()
      .primaryKey()
      .references(() => triggerEvents.eventId),
    reason: text({ enum: IGNORED_REASONS }).$type<IgnoreReason>().notNull(),
  },
  (table) => [
    check("usine_ignored_events_reason", sql`${table.reason} in ('superseded', 'revoked')`),
  ],
);

/** Cursors whose loss only repeats work; each owner validates its value. */
export const cursors = snakeCase.table(
  "usine_cursors",
  {
    cursorKey: text().primaryKey(),
    valueJson: text({ mode: "json" }).$type<unknown>().notNull(),
  },
  (table) => [check("usine_cursors_value_json_valid", jsonValid(table.valueJson))],
);

/** The latest payload of each Item, and the time a poll found it missing on GitHub. */
export const itemProjections = snakeCase.table(
  "usine_item_projections",
  {
    itemKey: text().$type<ItemKey>().primaryKey(),
    repository: text().$type<RepositoryName>(),
    source: text().$type<PluginName>().notNull(),
    stream: text().$type<StreamName>().notNull(),
    settledAt: text(),
    ordinal: integer({ mode: "number" }).notNull(),
    contentHash: text().notNull(),
    payloadJson: text({ mode: "json" }).$type<unknown>().notNull(),
    goneAt: text(),
  },
  (table) => [
    check("usine_item_projections_payload_json_valid", jsonValid(table.payloadJson)),
    index("usine_item_projection_repository").on(table.repository, table.ordinal),
  ],
);

/** Issues that a successful step reported, indexed for task detail. */
export const runIssues = snakeCase.table(
  "usine_run_issues",
  {
    repository: text().$type<RepositoryName>().notNull(),
    issueNumber: integer().$type<IssueNumber>().notNull(),
    runId: text().$type<RunId>().notNull(),
    attemptId: text().$type<AttemptId>().notNull(),
    itemKey: text().$type<ItemKey>().notNull(),
    createdAt: text().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.repository, table.issueNumber] }),
    index("usine_run_issues_run").on(table.runId),
  ],
);

/** The latest complete label catalog for each managed repository. */
export const repositoryLabelProjections = snakeCase.table(
  "usine_repository_label_projections",
  {
    repository: text().$type<RepositoryName>().primaryKey(),
    labelsJson: text({ mode: "json" }).$type<unknown>().notNull(),
  },
  (table) => [
    check("usine_repository_label_projections_labels_json_valid", jsonValid(table.labelsJson)),
  ],
);

/** The label changes of operator Board moves, each recorded before it's sent to GitHub. */
export const boardMoves = snakeCase.table(
  "usine_board_moves",
  {
    moveId: integer({ mode: "number" }).primaryKey({ autoIncrement: true }),
    repository: text().$type<RepositoryName>().notNull(),
    itemKey: text().$type<ItemKey>().notNull(),
    movedAt: text().notNull(),
    fromLane: text().notNull(),
    toLane: text().notNull(),
    addedJson: text({ mode: "json" }).$type<unknown>().notNull(),
    removedJson: text({ mode: "json" }).$type<unknown>().notNull(),
    /** Null for a move that an earlier version recorded, or one without a member. */
    movedBy: text().$type<OperatorActor>(),
    writerJson: text({ mode: "json" }).$type<unknown>(),
    /** Null until the label requests end, and for a move that an earlier version recorded. */
    answerJson: text({ mode: "json" }).$type<unknown>(),
  },
  (table) => [
    check("usine_board_moves_added_json_valid", jsonValid(table.addedJson)),
    check("usine_board_moves_removed_json_valid", jsonValid(table.removedJson)),
    check("usine_board_moves_writer_json_valid", jsonValid(table.writerJson)),
    check("usine_board_moves_answer_json_valid", jsonValid(table.answerJson)),
    index("usine_board_moves_item").on(table.itemKey, table.movedAt),
  ],
);

/** The pull requests that members merged through usine, each recorded after GitHub merged it. */
export const pullRequestMerges = snakeCase.table(
  "usine_pull_request_merges",
  {
    mergeId: integer({ mode: "number" }).primaryKey({ autoIncrement: true }),
    repository: text().$type<RepositoryName>().notNull(),
    itemKey: text().$type<ItemKey>().notNull(),
    pullRequest: integer({ mode: "number" }).notNull(),
    head: text().notNull(),
    commit: text().notNull(),
    method: text().notNull(),
    mergedBy: text().notNull(),
    mergedAt: text().notNull(),
  },
  (table) => [index("usine_pull_request_merges_item").on(table.itemKey, table.mergedAt)],
);

/**
 * The activity log: one immutable row for each event, in the order in which usine stored them.
 * `at` is when the event happened, so it doesn't always ascend with `sequence`.
 */
export const activity = snakeCase.table(
  "usine_activity",
  {
    sequence: integer({ mode: "number" }).primaryKey({ autoIncrement: true }),
    type: text().$type<ActivityEvent["type"]>().notNull(),
    category: text({ enum: ActivityCategory.literals }).notNull(),
    failed: integer({ mode: "boolean" }).notNull(),
    at: text().notNull(),
    repository: text().$type<RepositoryName>(),
    itemKey: text().$type<ItemKey>(),
    runId: text().$type<RunId>(),
    loopName: text().$type<LoopName>(),
    /** Null when nobody recorded who caused the event. */
    actorJson: text({ mode: "json" }).$type<ActivityActor>(),
    detailsJson: text({ mode: "json" }).$type<ActivityEvent["details"]>().notNull(),
    /** Set for an event that usine can learn from two sources; the second one stores nothing. */
    onceKey: text().unique("usine_activity_once_key"),
  },
  (table) => [
    check("usine_activity_details_json_valid", jsonValid(table.detailsJson)),
    // GitHub compares repository names without case, and so does every read of the log.
    index("usine_activity_repository").on(sql`lower(${table.repository})`, table.sequence),
    index("usine_activity_category").on(table.category, table.sequence),
    index("usine_activity_item").on(table.itemKey, table.sequence),
    index("usine_activity_run").on(table.runId, table.sequence),
    index("usine_activity_at").on(table.at),
  ],
);

const momentFields = () => ({
  runId: text().$type<RunId>().notNull(),
  attemptId: text().$type<AttemptId>().notNull(),
  moment: text({ enum: EFFECT_MOMENTS }).notNull(),
  outcome: text().$type<OutcomeName>(),
});

export const effectMoments = snakeCase.table(
  "usine_effect_moments",
  {
    momentId: integer().primaryKey({ autoIncrement: true }),
    ...momentFields(),
    recordedAt: text().notNull(),
    expandedAt: text(),
    expansionFailure: text(),
  },
  (table) => [index("usine_effect_moments_due").on(table.expandedAt, table.momentId)],
);

export const effectApplications = snakeCase.table(
  "usine_effect_applications",
  {
    applicationId: integer().primaryKey({ autoIncrement: true }),
    applicationKey: text().$type<EffectKey>().notNull(),
    ...momentFields(),
    loopName: text().$type<LoopName>().notNull(),
    effect: text().$type<EffectName>().notNull(),
    origin: text({ enum: EffectOrigin.literals }).notNull(),
    targetKey: text().$type<ItemKey>(),
    targetJson: text({ mode: "json" }).$type<Schema.Json>(),
    contextJson: text({ mode: "json" }).$type<Schema.Json>(),
    repository: text().$type<RepositoryName>().notNull(),
    argsJson: text({ mode: "json" }).$type<Schema.Json>().notNull(),
    state: text({
      enum: ["pending", "applying", "applied", ...EffectFailureState.literals, "reverted"],
    }).notNull(),
    deferred: integer({ mode: "boolean" }).notNull().default(false),
    idempotent: integer({ mode: "boolean" }).notNull().default(true),
    failure: text(),
    startedAt: text().notNull(),
    endedAt: text(),
    resultJson: text({ mode: "json" }).$type<Schema.Json>(),
    reverts: integer(),
  },
  (table) => [
    foreignKey({ columns: [table.reverts], foreignColumns: [table.applicationId] }),
    check("usine_effect_applications_args_valid", jsonValid(table.argsJson)),
    check(
      "usine_effect_applications_result_valid",
      sql`${table.resultJson} is null or ${jsonValid(table.resultJson)}`,
    ),
    index("usine_effect_applications_target").on(table.targetKey, table.startedAt),
    index("usine_effect_applications_attempt").on(table.attemptId),
    uniqueIndex("usine_tool_call_key")
      .on(table.applicationKey)
      .where(sql`${table.moment} = 'tool'`),
    index("usine_effect_applications_key").on(table.applicationKey),
    index("usine_effect_applications_state").on(table.state, table.applicationId),
  ],
);

/**
 * The check run that usine posted for a Run whose Loop names one, with the state it last posted.
 * A Run has at most one check run, on the head of the pull request that started it.
 */
export const runCheckRuns = snakeCase.table(
  "usine_run_check_runs",
  {
    runId: text()
      .$type<RunId>()
      .primaryKey()
      .references(() => runs.runId),
    repository: text().$type<RepositoryName>().notNull(),
    head: text().$type<CommitSha>().notNull(),
    name: text().$type<CheckRunName>().notNull(),
    checkRunId: integer({ mode: "number" }).$type<CheckRunId>().notNull(),
    state: text({ enum: CHECK_RUN_STATES }).$type<CheckRunState>().notNull(),
    postedAt: text().notNull(),
  },
  (table) => [index("usine_run_check_runs_state").on(table.state)],
);

/** Operator runtime toggles, separate from the authored Loop configuration. */
export const loopRuntime = snakeCase.table("usine_loop_runtime", {
  loopName: text().$type<LoopName>().primaryKey(),
  paused: integer({ mode: "boolean" }).notNull(),
});

/**
 * When each Loop last became subscribed to its stream: created, its trigger key changed, or
 * unpaused. `key` is null when an unpause recorded `since` before the core read the trigger.
 */
export const loopSubscriptions = snakeCase.table("usine_loop_subscriptions", {
  loopName: text().$type<LoopName>().primaryKey(),
  key: text(),
  since: text().notNull(),
});

/** A single row whose version invalidates cached operator projections. */
export const projectionRevision = snakeCase.table(
  "usine_projection_revision",
  {
    singleton: integer({ mode: "number" }).primaryKey().default(1),
    revision: integer({ mode: "number" }).notNull().default(0),
  },
  (table) => [check("usine_projection_revision_singleton", sql`${table.singleton} = 1`)],
);

export const attentionAcknowledgements = snakeCase.table(
  "usine_attention_acknowledgements",
  {
    id: text().notNull(),
    revision: text().$type<AttentionRevision>().notNull(),
    dismissedBy: text().$type<OperatorActor>(),
    dismissedAt: text().notNull(),
  },
  (table) => [primaryKey({ columns: [table.id, table.revision] })],
);
