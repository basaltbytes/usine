import { SettledItemState } from "@usine/core/project";
import { UpgradeWait } from "@usine/core/upgrade";
import { CiHandoff, WorkflowRunId } from "@usine/core/ci";
import { AgentName } from "@usine/core/agent";
import { BrainView } from "@usine/core/agent/brain";
import { TokenCount } from "@usine/core/agent/session";
import { AttemptId, AttemptNumber, AttemptTask, ProviderRetry } from "@usine/core/attempt";
import { OperatorAction, SessionTarget } from "@usine/core/attempt/channel";
import { Issue } from "@usine/core/step/result";
import { ItemRef, ItemKey } from "@usine/core/item";
import { LoopName, LoopPermissions, OutcomeName } from "@usine/core/loop";
import { OperatorLogin } from "@usine/core/operator";
import { RepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { RunAgain } from "@usine/core/run/again";
import { ApprovalDecision, ApprovalSource } from "@usine/core/run/approval";
import * as RunState from "@usine/core/run/state";
import { WorkerName } from "@usine/core/worker";
import { Can } from "@usine/core/can";
import { Message } from "@usine/core/message";
import { type Brand, Effect, Schema, Struct } from "effect";
import { AttemptSummaryView, AttemptView } from "./attempt.ts";
import { MachineView, MachineQuotaWait } from "../workers.ts";
import { TranscriptEventView, TranscriptPageCursor } from "../transcript.ts";
import { RunUsageView } from "./usage.ts";
import { openUnion } from "../open-union.ts";

/** The stored Run lifecycle state as shown in operator views. */
export const RunStateTag = Schema.Literals(RunState.STATE_TAGS);
/** The stored run lifecycle state as shown in operator views. */
export type RunStateTag = typeof RunStateTag.Type;

/** The fields of a run state as views show it: its label, built from the state's catalog entry. */
const stateFields = {
  /** The state in words, such as "Waiting for CI", with the code and the data of its entry. */
  label: Message,
};

/** A run state as views show it, of a state that this revision of the contract defines. */
export const KnownRunStateView = Schema.Union([
  Schema.TaggedStruct("Pending", stateFields),
  Schema.TaggedStruct("Waiting", stateFields),
  Schema.TaggedStruct("Queued", stateFields),
  Schema.TaggedStruct("Running", stateFields),
  Schema.TaggedStruct("AwaitingCi", stateFields),
  Schema.TaggedStruct("Succeeded", stateFields),
  Schema.TaggedStruct("HandedOff", stateFields),
  Schema.TaggedStruct("Failed", stateFields),
  Schema.TaggedStruct("Canceled", stateFields),
]);
/** A run state as views show it, of a state that this revision of the contract defines. */
export type KnownRunStateView = typeof KnownRunStateView.Type;

/**
 * A run state as views show it: its tag, such as `Running`, and its `label`. A state that a later
 * revision adds decodes to `{ _tag: "Unknown", tag, label }`; a client shows the label's sentence.
 */
export const RunStateView = openUnion(KnownRunStateView.members, stateFields);
/** A run state as views show it, or a state that the client doesn't know. */
export type RunStateView = typeof RunStateView.Type;

const NullableString = Schema.NullOr(Schema.String);

/**
 * What a member may do with a run now, by the ID of the operation each entry answers for. A
 * refused permission comes before a refused state.
 */
export const RunCan = Schema.Struct({
  approve: Can,
  retry: Can,
  retryWithCurrentAgent: Can,
  editAndRetry: Can,
  resolveFailure: Can,
  applyCiLabels: Can,
  pickOutcome: Can,
  cancel: Can,
  runAgain: Can,
  intervene: Can,
});
export type RunCan = typeof RunCan.Type;

/**
 * The operator's replacement task and roster Agent. The server derives the Agent's persona and
 * brain.
 */
export class EditAndRetry extends Schema.Class<
  EditAndRetry,
  Brand.Brand<"@usine/api/run/EditAndRetry">
>("@usine/orchestrator/EditAndRetry")({
  /** The replacement task text for subsequent attempts. */
  task: AttemptTask,
  /** The loaded agent to use for subsequent attempts. */
  agent: AgentName,
}) {}

/** An action for a specific live Attempt and session, so stale controls cannot target a new Attempt. */
export class SessionIntervention extends Schema.Class<
  SessionIntervention,
  Brand.Brand<"@usine/api/run/SessionIntervention">
>("@usine/orchestrator/SessionIntervention")({
  /** The attempt associated with this entry. */
  attemptId: AttemptId,
  /** The parent or child session to receive the intervention. */
  target: SessionTarget.pipe(Schema.withDecodingDefaultKey(Effect.succeed({ _tag: "Parent" }))),
  /** The message or session control requested by the operator. */
  action: OperatorAction,
}) {}

/** A Run's approval: when it was given and, if recorded, who gave it and through which channel. */
export class ApprovalView extends Schema.Class<
  ApprovalView,
  Brand.Brand<"@usine/api/run/ApprovalView">
>("@usine/orchestrator/ApprovalView")({
  /** The recorded approval time as an ISO 8601 timestamp. */
  approvedAt: Schema.String,
  /** Null for approvals given before the approver was recorded. */
  source: Schema.NullOr(ApprovalSource),
}) {}

/**
 * How a running Run shows a restart of its server. A client shows `line` while `active`, and also
 * over the last state it read while it can't reach the server.
 */
export class ReconnectionView extends Schema.Class<
  ReconnectionView,
  Brand.Brand<"@usine/api/run/ReconnectionView">
>("@usine/orchestrator/ReconnectionView")({
  /** The line to show, such as `Reconnecting`. */
  line: Schema.NonEmptyString,
  /** Whether the server itself hasn't reached the Run's open Attempt yet since it started. */
  active: Schema.Boolean,
}) {}

/** A Run with its Attempts, result links, and available operator actions. */
export class RunView extends Schema.Class<RunView, Brand.Brand<"@usine/api/run/RunView">>(
  "@usine/orchestrator/RunView",
)({
  /** The persistent run identity. */
  id: RunId,
  /** The opaque identity of the item that started the run. */
  itemKey: ItemKey,
  item: ItemRef,
  issues: Schema.Array(Issue).pipe(Schema.withConstructorDefault(Effect.succeed([]))),
  /** The project-qualified loop name. */
  loop: LoopName,
  /** The managed repo, in `owner/name` form. */
  repository: RepositoryName,
  /** The referenced agent name. */
  agent: AgentName,
  /** The saved agent definition's brain, including any edit-and-retry amendment. */
  agentBrain: BrainView,
  /** The current lifecycle state, with its label. */
  state: RunStateView,
  /** The pushed head and completion actions while CI is pending. */
  ciWait: Schema.NullOr(CiHandoff).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
    Schema.withConstructorDefault(Effect.succeed(null)),
  ),
  /** The CI failure and fix run that continues the work, or null. */
  handoff: Schema.NullOr(RunState.HandedOff).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
    Schema.withConstructorDefault(Effect.succeed(null)),
  ),
  /** The idle upgrade deferring this run before it reserves a worker slot. */
  upgradeWait: Schema.NullOr(UpgradeWait).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
    Schema.withConstructorDefault(Effect.succeed(null)),
  ),
  /** How to show a restart of the server, or null unless an Attempt of the Run is open. */
  reconnection: Schema.NullOr(ReconnectionView).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
    Schema.withConstructorDefault(Effect.succeed(null)),
  ),
  /** The pending provider-capacity retry, or null when none is scheduled. */
  providerRetry: Schema.NullOr(ProviderRetry).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
    Schema.withConstructorDefault(Effect.succeed(null)),
  ),
  /** The worker quota refusal while this run waits for its machine, or null. */
  machineWait: Schema.NullOr(MachineQuotaWait).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
    Schema.withConstructorDefault(Effect.succeed(null)),
  ),
  /**
   * The sentence that says that usine reconnects to the running attempt after a restart, with the
   * last error, or null while no try has failed.
   */
  reconnecting: Schema.NullOr(Message).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
    Schema.withConstructorDefault(Effect.succeed(null)),
  ),
  /** Whether the loop is currently paused. */
  loopPaused: Schema.Boolean,
  /** The run opening time as an ISO 8601 timestamp. */
  openedAt: Schema.String,
  /**
   * When the Run last succeeded, failed, or was canceled, even before any Attempt. Null while open;
   * a retry reopens a failed Run and clears it.
   */
  closedAt: Schema.NullOr(Schema.String),
  /** The effective task text, including any edit-and-retry amendment. */
  task: Schema.String,
  /** The recorded attempts in attempt-number order. */
  attempts: Schema.Array(AttemptView),
  /**
   * The approval the Run consumed, or null until one arrives. Always null for a Loop with
   * `approval: none`.
   */
  approval: Schema.NullOr(ApprovalView),
  /** What decided whether the run needs an approval, or null for older events. */
  approvalDecision: Schema.NullOr(ApprovalDecision).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
    Schema.withConstructorDefault(Effect.succeed(null)),
  ),
  /**
   * The closed Run that the operator ran again to open this one, and who asked, or null for a
   * trigger-opened Run. Its time is `openedAt`.
   */
  runAgain: Schema.NullOr(RunAgain),
  /** The successful result message, or null without one. */
  resultMessage: NullableString,
  /** The pull request URL reported by a successful attempt, or null without one. */
  pullRequestUrl: NullableString,
  /** Whether the run failed and nobody resolved its latest failure, which keeps it needing a person. */
  failureUnresolved: Schema.Boolean.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(false)),
    Schema.withConstructorDefault(Effect.succeed(false)),
  ),
  /** Whether this member may act on the run now, by operation ID, and why not when refused. */
  can: RunCan,
  /**
   * The Loop's outcomes that the operator can pick to close the run as succeeded, when its latest
   * unresolved failure is a successful report without an outcome that usine could apply. Absent
   * for other runs, so Run lists stay small.
   */
  pickableOutcomes: OutcomeName.pipe(Schema.NonEmptyArray, Schema.optionalKey),
  /** GitHub Actions runs named by an unresolved incomplete CI wait. */
  incompleteWorkflowRunIds: WorkflowRunId.pipe(Schema.Array, Schema.optionalKey),
}) {}

/** Run metadata for polling views; prompts and result text are available on run detail. */
export class RunSummaryView extends Schema.Class<
  RunSummaryView,
  Brand.Brand<"@usine/api/run/RunSummaryView">
>("@usine/orchestrator/RunSummaryView")({
  ...Struct.omit(RunView.fields, ["task", "resultMessage", "attempts", "item", "issues"]),
  /** The attempts' state and timing without their task prompts. */
  attempts: Schema.Array(AttemptSummaryView),
}) {}

const Milliseconds = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/** The time a Run's Attempts worked, summed per Attempt. */
export class RunDurationView extends Schema.Class<
  RunDurationView,
  Brand.Brand<"@usine/api/run/RunDurationView">
>("@usine/orchestrator/RunDurationView")({
  /** The ended Attempts' time, each from start to recorded end. */
  endedMillis: Milliseconds,
  /** The start of the running Attempt, or null if none runs. */
  runningSince: Schema.NullOr(Schema.String),
  /**
   * The number of ended Attempts closed before end times were recorded, excluded from the total.
   */
  unmeasured: Count,
}) {}

/**
 * An Attempt on the Run's Loop and Item whose parent task isn't confirmed stopped. The open Run
 * starts no Attempt until a reconcile confirms the stop (#523).
 */
export class UnconfirmedStopView extends Schema.Class<
  UnconfirmedStopView,
  Brand.Brand<"@usine/api/run/UnconfirmedStopView">
>("@usine/orchestrator/UnconfirmedStopView")({
  /** The Run of the Attempt: this Run, or an earlier Run of the Loop on the Item. */
  runId: RunId,
  /** The one-based attempt number within the run. */
  attemptNumber: AttemptNumber,
  /** The configured worker name. */
  worker: WorkerName,
}) {}

/**
 * The operator's own GitHub token, which a personal identity gives every Attempt on a local
 * Worker. Unlike an App token, it reaches every repository of the account and doesn't expire.
 */
export class PersonalTokenView extends Schema.Class<
  PersonalTokenView,
  Brand.Brand<"@usine/api/run/PersonalTokenView">
>("@usine/orchestrator/PersonalTokenView")({
  /** The login of the account whose token the Attempts use. */
  login: OperatorLogin,
  /**
   * The Run's repository access. GitHub doesn't enforce `read` on this token: only the checkout's
   * pre-push hook refuses pushes, and nothing refuses writes through the GitHub API.
   */
  permissions: LoopPermissions,
}) {}

/** A Run with its triggering Event payload, a page of its transcript, and its usage. */
export class RunDetailView extends Schema.Class<
  RunDetailView,
  Brand.Brand<"@usine/api/run/RunDetailView">
>("@usine/orchestrator/RunDetailView")({
  /** The run summary and its attempts. */
  run: RunView,
  /** Whether the loaded agent differs from the saved definition; false if no longer loaded. */
  agentDefinitionChanged: Schema.Boolean,
  /** The deduplication key of the event that opened the run. */
  eventDedupKey: Schema.String,
  /** The saved event payload used for trigger evaluation and task rendering. */
  eventPayload: Schema.Json,
  /** Transcript events selected by the cold, tail, or earlier-page request. */
  transcript: Schema.Array(TranscriptEventView),
  /**
   * The current session controls, included even when their last activity is before the transcript
   * page.
   */
  sessionState: Schema.Array(TranscriptEventView),
  /** Per-attempt cursors for earlier transcript rows omitted from this response. */
  earlierTranscript: Schema.Array(TranscriptPageCursor),
  /** The Worker of the newest Attempt, or null before the first Attempt. */
  worker: Schema.NullOr(WorkerName).pipe(Schema.withConstructorDefault(Effect.succeed(null))),
  /**
   * The state of the Run's Item from the newest poll if the Item is closed, merged, or gone, else
   * null. Needs attention leaves out a failed Run on such an Item.
   */
  settledItemState: Schema.NullOr(SettledItemState).pipe(
    Schema.withConstructorDefault(Effect.succeed(null)),
  ),
  /** Summed attempt wall time and start times of attempts still running. */
  duration: RunDurationView.pipe(
    Schema.withConstructorDefault(
      Effect.succeed(RunDurationView.make({ endedMillis: 0, runningSince: null, unmeasured: 0 })),
    ),
  ),
  /** Reported session tokens and costs across the run attempts. */
  usage: RunUsageView.pipe(
    Schema.withConstructorDefault(
      Effect.succeed(RunUsageView.make({ tokens: TokenCount.make(0), pools: [], sessions: [] })),
    ),
  ),
  /** The unconfirmed stop that keeps the open Run from starting an Attempt, or null. */
  unconfirmedStop: Schema.NullOr(UnconfirmedStopView).pipe(
    Schema.withConstructorDefault(Effect.succeed(null)),
  ),
  /**
   * The machine a provisioned Worker creates or holds for the Run's next or running Attempt, or
   * null.
   */
  machine: Schema.NullOr(MachineView).pipe(Schema.withConstructorDefault(Effect.succeed(null))),
  /** The token of the Run's Attempts when usine acts on GitHub as a personal identity, or null. */
  personalToken: Schema.NullOr(PersonalTokenView).pipe(
    Schema.withConstructorDefault(Effect.succeed(null)),
  ),
}) {}
