import { CheckRunName } from "@usine/core/check-run";
import { CiMissingLoopLabels, CiPolicy } from "@usine/core/ci";
import { Agent, AgentName } from "@usine/core/agent";
import { BaseBranchFailsRefund, CycleGeneration, CycleLimit } from "@usine/core/cycle-budget";
import { BrainSpec, ModelId, StoredBrain } from "@usine/core/agent/brain";
import {
  Attempt,
  FailureResolution,
  AttemptNumber,
  AttemptTask,
  AttemptId,
  ContainerOutOfMemoryKills,
  totalOutOfMemoryKills,
} from "@usine/core/attempt";
import * as AttemptChannel from "@usine/core/attempt/channel";
import { AttemptOutcome } from "@usine/core/attempt/outcome";
import { AttemptSalvage } from "@usine/core/attempt/salvage";
import { AttemptStart, OperatorRetryStart, StartedAfterRestart } from "@usine/core/attempt/start";
import { Event, DedupKey, EventId } from "@usine/core/event";
import { ApprovalRequirement, ItemMode, LoopName, LoopPermissions } from "@usine/core/loop";
import { ItemKey } from "@usine/core/item";
import { CommitSha, RepositoryName, RepositoryRevision } from "@usine/core/repository";
import { OperatorActor } from "@usine/core/operator";
import { RunId, Run } from "@usine/core/run";
import { RunAgain } from "@usine/core/run/again";
import {
  ApprovalChannel,
  ApprovalDecision,
  ApprovalSource,
  RunApproval,
} from "@usine/core/run/approval";
import { StepName, Step } from "@usine/core/step";
import { TargetWorkers, WorkerKind, WorkerName } from "@usine/core/worker";
import * as RunState from "@usine/core/run/state";
import { Comment, StepResult } from "@usine/core/step/result";
import { Array as EffectArray, DateTime, Effect, flow, Option, Schema, Struct } from "effect";
import { EnginePersistenceError, RunStoreError } from "../engine/error.ts";
import { Submission } from "../engine/submission.ts";
import { IgnoreReason } from "@usine/core/run/submission";
import { ProjectionRevision, RunEvent, RunSummary, AttemptSummary } from "../run-reader/model.ts";
import { TranscriptEntry, TranscriptSequence } from "../transcript.ts";

export const EventRouteRow = Schema.Struct({
  eventId: EventId,
  dedupKey: DedupKey,
  payload: Schema.Json,
  receivedAt: Schema.DateTimeUtcFromString,
  itemKey: ItemKey,
  loop: LoopName,
  step: StepName,
  approval: ApprovalRequirement,
  approvalDecision: Schema.NullOr(ApprovalDecision),
  lane: Schema.NullOr(Schema.NonEmptyString),
  itemMode: Schema.OptionFromNullOr(ItemMode),
  permissions: LoopPermissions,
  check: Schema.NullOr(CheckRunName),
  loopWorkers: Schema.NullOr(TargetWorkers),
  ciPolicy: Schema.NullOr(CiPolicy),
  ciInstructions: Schema.NullOr(Schema.NonEmptyString),
  ciRefund: Schema.NullOr(BaseBranchFailsRefund),
  ciFailureHead: Schema.NullOr(CommitSha),
  ciOnGreen: Submission.fields.ciOnGreen,
  ciInheritedMissingLabels: Schema.NullOr(CiMissingLoopLabels),
  outcomeInstructions: Schema.NullOr(Schema.NonEmptyString),
  effectInstructions: Schema.NullOr(Schema.NonEmptyString),
  cycleLimit: Schema.NullOr(CycleLimit),
  cycleGeneration: CycleGeneration,
  factoryDepth: Submission.fields.factoryDepth,
  subject: Submission.fields.subject,
  repository: RepositoryName,
  revision: RepositoryRevision,
  task: AttemptTask,
  agent: Agent,
});
export type EventRouteRow = typeof EventRouteRow.Type;

/**
 * The route columns that a Run snapshot shows. `usine export-run` reads snapshots from databases
 * that it doesn't migrate, so it can't export from a database older than any of these columns.
 */
export const snapshotRouteColumns = [
  "eventId",
  "dedupKey",
  "payload",
  "receivedAt",
  "itemKey",
  "itemMode",
  "permissions",
  "check",
  "ciPolicy",
  "factoryDepth",
  "subject",
  "agent",
] as const satisfies ReadonlyArray<keyof EventRouteRow>;
const SnapshotRouteRow = Schema.Struct(Struct.pick(EventRouteRow.fields, snapshotRouteColumns));

export const RunRow = Schema.Struct({
  itemKey: ItemKey,
  repository: RepositoryName,
  revision: RepositoryRevision,
  task: AttemptTask,
  agent: Agent,
  runId: RunId,
  eventId: EventId,
  loop: LoopName,
  state: RunState.RunState,
  resolvedFailureAttemptId: Schema.NullOr(AttemptId),
  openedAt: Schema.DateTimeUtcFromString,
  closedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  stepName: StepName,
  result: Schema.NullOr(StepResult),
  approvalDecision: Schema.NullOr(ApprovalDecision),
  lane: Schema.NullOr(Schema.NonEmptyString),
  approvedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  approvalChannel: Schema.NullOr(ApprovalChannel),
  approver: Schema.NullOr(OperatorActor),
  againFrom: Schema.NullOr(RunId),
  againRequestedBy: Schema.NullOr(OperatorActor),
});
export type RunRow = typeof RunRow.Type;

export const AttemptRow = Schema.Struct({
  attemptId: AttemptId,
  runId: RunId,
  stepName: StepName,
  worker: WorkerName,
  workerKind: Schema.NullOr(WorkerKind),
  number: AttemptNumber,
  brain: StoredBrain,
  task: AttemptTask,
  agent: AgentName,
  operatorIntervened: Schema.Boolean,
  parentModel: Schema.NullOr(ModelId),
  startedAt: Schema.DateTimeUtcFromString,
  outcome: Schema.NullOr(AttemptOutcome),
  result: Schema.NullOr(StepResult),
  endedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  salvage: Schema.NullOr(AttemptSalvage),
  start: Schema.NullOr(AttemptStart),
  failureResolution: Schema.NullOr(FailureResolution),
  reattachedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  comments: Comment.pipe(Schema.Array, Schema.NullOr),
  outOfMemory: ContainerOutOfMemoryKills.pipe(Schema.Array, Schema.NullOr),
});
export type AttemptRow = typeof AttemptRow.Type;

export const RunSummaryRow = Schema.Struct({
  ...Struct.omit(RunRow.fields, ["task", "result", "revision", "stepName", "agent"]),
  agent: RunSummary.fields.agent,
  pullRequestUrl: Schema.NullOr(Schema.String),
});
export type RunSummaryRow = typeof RunSummaryRow.Type;

export const AttemptSummaryRow = Schema.Struct(
  Struct.omit(AttemptRow.fields, ["task", "comments", "result"]),
);
export type AttemptSummaryRow = typeof AttemptSummaryRow.Type;
export const decodeRunSummaryRows = Schema.decodeUnknownEffect(Schema.Array(RunSummaryRow));
export const decodeAttemptSummaryRows = Schema.decodeUnknownEffect(Schema.Array(AttemptSummaryRow));

export const TranscriptRow = Schema.Struct({
  sequence: TranscriptSequence,
  attemptId: AttemptId,
  direction: AttemptChannel.Direction,
  envelope: TranscriptEntry.fields.envelope,
  receivedAt: Schema.DateTimeUtcFromString,
});
export type TranscriptRow = typeof TranscriptRow.Type;

const RunIdRow = Schema.Struct({ runId: RunId });
const DiscardRow = Schema.Struct({ reason: IgnoreReason });

const ProjectionRevisionRow = Schema.Struct({ revision: ProjectionRevision });

const RunEventRow = Schema.Struct({
  runId: RunId,
  eventId: EventId,
  dedupKey: DedupKey,
  payload: Schema.Json,
  receivedAt: Schema.DateTimeUtcFromString,
});

const ReopeningRow = Schema.Struct({ ...EventRouteRow.fields, reopening: Schema.Int });
const ReopenedEventRow = Schema.Struct({ eventId: EventId, dedupKey: DedupKey });

export const decodeEventRoutes = Schema.decodeUnknownEffect(Schema.Array(EventRouteRow));
export const decodeSnapshotRoutes = Schema.decodeUnknownEffect(Schema.Array(SnapshotRouteRow));
export const decodeReopenings = Schema.decodeUnknownEffect(Schema.Array(ReopeningRow));
export const decodeReopenedEvents = Schema.decodeUnknownEffect(Schema.Array(ReopenedEventRow));
export const decodeRunRows = Schema.decodeUnknownEffect(Schema.Array(RunRow));
export const decodeRunEventRows = Schema.decodeUnknownEffect(Schema.Array(RunEventRow));
export const decodeAttemptRows = Schema.decodeUnknownEffect(Schema.Array(AttemptRow));
export const decodeRunIds = Schema.decodeUnknownEffect(Schema.Array(RunIdRow));
export const decodeDiscards = Schema.decodeUnknownEffect(Schema.Array(DiscardRow));
export const decodeProjectionRevision = Schema.decodeUnknownEffect(
  Schema.Array(ProjectionRevisionRow),
);
export const decodeTranscriptRows = Schema.decodeUnknownEffect(Schema.Array(TranscriptRow));

export const encodePayload = flow(Schema.encodeEffect(Schema.Json), Effect.orDie);
export const encodeDateTime = DateTime.formatIso;
export const encodeRunState = flow(Schema.encodeEffect(RunState.RunState), Effect.orDie);
export const encodeOutcome = flow(Schema.encodeEffect(AttemptOutcome), Effect.orDie);
export const encodeSalvage = flow(Schema.encodeEffect(AttemptSalvage), Effect.orDie);
export const encodeComments = flow(Schema.encodeEffect(Schema.Array(Comment)), Effect.orDie);
export const encodeOutOfMemory = flow(
  Schema.encodeEffect(Schema.Array(ContainerOutOfMemoryKills)),
  Effect.orDie,
);
export const decodeOutOfMemory = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({ outOfMemory: ContainerOutOfMemoryKills.pipe(Schema.Array, Schema.NullOr) }),
  ),
);
export const encodeFailureResolution = flow(Schema.encodeEffect(FailureResolution), Effect.orDie);
export const encodeAttemptStart = flow(Schema.encodeEffect(AttemptStart), Effect.orDie);
export const decodeNextStarts = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      nextStart: Schema.NullOr(Schema.Union([OperatorRetryStart, StartedAfterRestart])),
    }),
  ),
);
export const encodeStepResult = flow(Schema.encodeEffect(StepResult), Effect.orDie);
export const encodeEnvelope = flow(Schema.encodeEffect(AttemptChannel.Envelope), Effect.orDie);
export const encodeAgent = flow(Schema.encodeEffect(Agent), Effect.orDie);
export const encodeBrainSpec = flow(Schema.encodeEffect(BrainSpec), Effect.orDie);

const isRunStoreError = Schema.is(RunStoreError);

export const persistence =
  (operation: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, RunStoreError, R> =>
    Effect.mapError(effect, (error) =>
      isRunStoreError(error) ? error : EnginePersistenceError.make({ operation, cause: error }),
    );

/** The Event columns shared by route rows and Run Event rows. */
type EventColumns = Pick<EventRouteRow, "eventId" | "dedupKey" | "payload" | "receivedAt">;

export const eventFromRow = (row: EventColumns): Event =>
  Event.make({
    id: row.eventId,
    dedupKey: row.dedupKey,
    payload: row.payload,
    receivedAt: row.receivedAt,
  });

export const runEventFromRow = (row: typeof RunEventRow.Type): RunEvent =>
  RunEvent.make({ runId: row.runId, event: eventFromRow(row) });

export const submissionFromRow = (row: EventRouteRow): Submission =>
  Submission.make({
    event: eventFromRow(row),
    itemKey: row.itemKey,
    source: Option.none(),
    loop: row.loop,
    step: row.step,
    approval: row.approval,
    approvalDecision: Option.fromNullishOr(row.approvalDecision),
    lane: Option.fromNullishOr(row.lane),
    itemMode: row.itemMode,
    permissions: row.permissions,
    check: Option.fromNullishOr(row.check),
    loopWorkers: Option.fromNullishOr(row.loopWorkers),
    ciPolicy: Option.fromNullishOr(row.ciPolicy),
    ciInstructions: Option.fromNullishOr(row.ciInstructions),
    ciRefund: Option.fromNullishOr(row.ciRefund),
    ciFailureHead: Option.fromNullishOr(row.ciFailureHead),
    ciOnGreen: row.ciOnGreen,
    ciInheritedMissingLabels: Option.fromNullishOr(row.ciInheritedMissingLabels),
    outcomeInstructions: Option.fromNullishOr(row.outcomeInstructions),
    effectInstructions: Option.fromNullishOr(row.effectInstructions),
    cycleLimit: Option.fromNullishOr(row.cycleLimit),
    cycleGeneration: row.cycleGeneration,
    factoryDepth: row.factoryDepth,
    subject: row.subject,
    repository: row.repository,
    revision: row.revision,
    task: row.task,
    agent: row.agent,
  });

export const runFromRow = (
  row: Pick<RunRow, "runId" | "eventId" | "loop" | "state" | "openedAt">,
): Run =>
  Run.make({
    id: row.runId,
    eventId: row.eventId,
    loop: row.loop,
    state: row.state,
    openedAt: row.openedAt,
  });

export const approvalFromRow = (
  row: Pick<RunRow, "approvedAt" | "approvalChannel" | "approver">,
): Option.Option<RunApproval> =>
  Option.map(Option.fromNullishOr(row.approvedAt), (approvedAt) =>
    RunApproval.make({
      approvedAt,
      source: Option.map(Option.fromNullishOr(row.approvalChannel), (channel) =>
        ApprovalSource.make({ channel, approver: Option.fromNullishOr(row.approver) }),
      ),
    }),
  );

export const runAgainFromRow = (
  row: Pick<RunRow, "againFrom" | "againRequestedBy">,
): Option.Option<RunAgain> =>
  Option.map(Option.fromNullishOr(row.againFrom), (from) =>
    RunAgain.make({ from, requestedBy: Option.fromNullishOr(row.againRequestedBy) }),
  );

export const stepFromRow = (row: RunRow): Step =>
  Step.make({
    runId: row.runId,
    name: row.stepName,
    result: Option.fromNullishOr(row.result),
  });

const attemptSummaryFromRow = (row: AttemptSummaryRow): AttemptSummary =>
  AttemptSummary.make({
    id: row.attemptId,
    runId: row.runId,
    stepName: row.stepName,
    worker: row.worker,
    workerKind: Option.fromNullishOr(row.workerKind),
    number: row.number,
    brain: row.brain,
    agent: row.agent,
    operatorIntervened: row.operatorIntervened,
    parentModel: Option.fromNullishOr(row.parentModel),
    startedAt: row.startedAt,
    outcome: Option.fromNullishOr(row.outcome),
    endedAt: Option.fromNullishOr(row.endedAt),
    salvage: Option.fromNullishOr(row.salvage),
    start: Option.fromNullishOr(row.start),
    failureResolution: Option.fromNullishOr(row.failureResolution),
    reattachedAt: Option.fromNullishOr(row.reattachedAt),
    outOfMemory: Option.liftPredicate(
      row.outOfMemory ?? [],
      EffectArray.isReadonlyArrayNonEmpty,
    ).pipe(Option.map(totalOutOfMemoryKills)),
  });

export const attemptFromRow = (row: AttemptRow): Attempt =>
  Attempt.make({
    ...attemptSummaryFromRow(row),
    task: row.task,
    comments: row.comments ?? [],
    result: Option.fromNullishOr(row.result),
  });

export const runSummaryFromRow = (
  row: RunSummaryRow,
  storedAttempts: ReadonlyArray<AttemptSummaryRow>,
): RunSummary =>
  RunSummary.make({
    itemKey: row.itemKey,
    run: runFromRow(row),
    pullRequestUrl: row.pullRequestUrl,
    attempts: storedAttempts.map(attemptSummaryFromRow),
    resolvedFailureAttemptId: Option.fromNullishOr(row.resolvedFailureAttemptId),
    closedAt: Option.fromNullishOr(row.closedAt),
    approval: approvalFromRow(row),
    approvalDecision: Option.fromNullishOr(row.approvalDecision),
    lane: Option.fromNullishOr(row.lane),
    runAgain: runAgainFromRow(row),
    repository: row.repository,
    agent: row.agent,
  });

export const transcriptEntryFromRow = (row: TranscriptRow): TranscriptEntry =>
  TranscriptEntry.make({
    sequence: row.sequence,
    attemptId: row.attemptId,
    direction: row.direction,
    envelope: row.envelope,
    receivedAt: row.receivedAt,
  });
