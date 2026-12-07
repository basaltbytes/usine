import { CiHandoff } from "@usine/core/ci";
import { UpgradeWait } from "@usine/engine/engine";
import { SettledItemState } from "@usine/config/board";
import { AgentName } from "@usine/core/agent";
import { BrainSpec } from "@usine/core/agent/brain";
import { TokenCount } from "@usine/core/agent/session";
import { AttemptId, AttemptNumber, AttemptTask, ProviderRetry } from "@usine/core/attempt";
import { OperatorAction, SessionTarget } from "@usine/core/attempt/channel";
import { ItemKey } from "@usine/core/item";
import { LoopName, LoopPermissions, OutcomeName } from "@usine/core/loop";
import { OperatorLogin } from "@usine/core/operator";
import { RepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { RunAgain } from "@usine/core/run/again";
import { ApprovalSource } from "@usine/core/run/approval";
import * as RunState from "@usine/core/run/state";
import { WorkerName } from "@usine/core/worker";
import { type Brand, Effect, Schema, Struct } from "effect";
import { AttemptSummaryView, AttemptView } from "./attempt.ts";
import { MachineView, MachineQuotaWait } from "./machines.ts";
import { TranscriptEventView, TranscriptPageCursor } from "./transcript.ts";
import { RunUsageView } from "./usage/view.ts";

/** The stored Run lifecycle state as shown in operator views. */
export const RunStateTag = Schema.Literals(RunState.STATE_TAGS);
/** The stored run lifecycle state as shown in operator views. */
export type RunStateTag = typeof RunStateTag.Type;

const NullableString = Schema.NullOr(Schema.String);

/**
 * The operator's replacement task and roster Agent. The server derives the Agent's persona and
 * brain.
 */
export class EditAndRetry extends Schema.Class<
  EditAndRetry,
  Brand.Brand<"@usine/orchestrator/operator/run/EditAndRetry">
>("@usine/orchestrator/EditAndRetry")({
  /** The replacement task text for subsequent attempts. */
  task: AttemptTask,
  /** The loaded agent to use for subsequent attempts. */
  agent: AgentName,
}) {}

/** An action for a specific live Attempt and session, so stale controls cannot target a new Attempt. */
export class SessionIntervention extends Schema.Class<
  SessionIntervention,
  Brand.Brand<"@usine/orchestrator/operator/run/SessionIntervention">
>("@usine/orchestrator/SessionIntervention")({
  /** The attempt associated with this entry. */
  attemptId: AttemptId,
  /** The parent or child session to receive the intervention. */
  target: SessionTarget.pipe(Schema.withDecodingDefaultKey(Effect.succeed({ _tag: "Parent" }))),
  /** The message or session control requested by the operator. */
  action: OperatorAction,
}) {}

/** The requested Agent isn't in the loaded roster. */
export class RosterAgentNotFoundError extends Schema.TaggedError<
  RosterAgentNotFoundError,
  Brand.Brand<"@usine/orchestrator/operator/run/RosterAgentNotFoundError">
>("@usine/orchestrator/RosterAgentNotFoundError")("RosterAgentNotFoundError", {
  /** The referenced agent name. */
  agent: AgentName,
  /** The diagnostic text to show to the operator. */
  message: Schema.String,
}) {}

/** The Run's Loop isn't in the loaded instance, so a new Run of it can't be opened. */
export class LoopNotFoundError extends Schema.TaggedError<
  LoopNotFoundError,
  Brand.Brand<"@usine/orchestrator/operator/run/LoopNotFoundError">
>("@usine/orchestrator/LoopNotFoundError")("LoopNotFoundError", {
  /** The project-qualified loop name. */
  loop: LoopName,
  /** The diagnostic text to show to the operator. */
  message: Schema.String,
}) {}

/** A Run's approval: when it was given and, if recorded, who gave it and through which channel. */
export class ApprovalView extends Schema.Class<
  ApprovalView,
  Brand.Brand<"@usine/orchestrator/operator/run/ApprovalView">
>("@usine/orchestrator/ApprovalView")({
  /** The recorded approval time as an ISO 8601 timestamp. */
  approvedAt: Schema.String,
  /** Null for approvals given before the approver was recorded. */
  source: Schema.NullOr(ApprovalSource),
}) {}

/** A Run with its Attempts, result links, and available operator actions. */
export class RunView extends Schema.Class<
  RunView,
  Brand.Brand<"@usine/orchestrator/operator/run/RunView">
>("@usine/orchestrator/RunView")({
  /** The persistent run identity. */
  id: RunId,
  /** The stored item identity, including its stream and repository. */
  itemKey: ItemKey,
  /** The project-qualified loop name. */
  loop: LoopName,
  /** The managed repo, in `owner/name` form. */
  repository: RepositoryName,
  /** The referenced agent name. */
  agent: AgentName,
  /** The saved agent definition's brain, including any edit-and-retry amendment. */
  agentBrain: BrainSpec,
  /** The current lifecycle state. */
  state: RunStateTag,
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
  /** The saved approval decision, or null for older events. */
  approvalReason: Schema.NullOr(Schema.NonEmptyString).pipe(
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
  /** Whether the run is waiting for approval. */
  canApprove: Schema.Boolean,
  /** Whether the run can accept an operator retry. */
  canRetry: Schema.Boolean,
  /**
   * Whether the latest failed Attempt still requests attention, independent of retry availability.
   */
  canResolveFailure: Schema.Boolean,
  /**
   * Whether the latest unresolved failure ended a CI wait whose CI didn't finish, so the operator
   * can apply its completion labels after CI on its head passes.
   */
  canApplyCiLabels: Schema.Boolean.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(false)),
    Schema.withConstructorDefault(Effect.succeed(false)),
  ),
  /**
   * The Loop's outcomes that the operator can pick to close the run as succeeded, when its latest
   * unresolved failure is a successful report without an outcome that usine could apply. Absent
   * for other runs, so Run lists stay small.
   */
  pickableOutcomes: OutcomeName.pipe(Schema.NonEmptyArray, Schema.optionalKey),
  /** Whether the run is still open and can be canceled. */
  canCancel: Schema.Boolean,
  /**
   * Whether the Run succeeded or was canceled, so the operator can open a new Run for its Item
   * state.
   */
  canRunAgain: Schema.Boolean,
}) {}

/** Run metadata for polling views; prompts and result text are available on run detail. */
export class RunSummaryView extends Schema.Class<
  RunSummaryView,
  Brand.Brand<"@usine/orchestrator/operator/run/RunSummaryView">
>("@usine/orchestrator/RunSummaryView")({
  ...Struct.omit(RunView.fields, ["task", "resultMessage", "attempts"]),
  /** The attempts' state and timing without their task prompts. */
  attempts: Schema.Array(AttemptSummaryView),
}) {}

const Milliseconds = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/** The time a Run's Attempts worked, summed per Attempt. */
export class RunDurationView extends Schema.Class<
  RunDurationView,
  Brand.Brand<"@usine/orchestrator/operator/run/RunDurationView">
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
  Brand.Brand<"@usine/orchestrator/operator/run/UnconfirmedStopView">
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
  Brand.Brand<"@usine/orchestrator/operator/run/PersonalTokenView">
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
  Brand.Brand<"@usine/orchestrator/operator/run/RunDetailView">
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
