import { rawItemRef } from "@usine/core/item";
import type { RunId } from "@usine/core/run";
import { AttemptNumber, pendingProviderRetry, ProviderRetry } from "@usine/core/attempt";
import type { Worker as ConfigWorker } from "@usine/config/factory";
import * as AttemptChannel from "@usine/core/attempt/channel";
import { AttemptFailure } from "@usine/core/attempt/failure";
import { AttemptOutcome } from "@usine/core/attempt/outcome";
import { LoopName, type OutcomeName } from "@usine/core/loop";
import * as RunState from "@usine/core/run/state";
import { runStateCan } from "./can.ts";
import { runStateView } from "./run-state.ts";
import { quotaWaits } from "./machines/projection.ts";
import type { ProvisioningPause, ReconnectingRun } from "../worker-status.ts";
import { brainView } from "@usine/api/brain";
import { coreMessage } from "@usine/api/messages";
import { sessionEventView } from "@usine/api/session";
import { type CredentialHolderOf, SshDestination, type WorkerName } from "@usine/core/worker";
import {
  type RunSnapshot,
  type RunSummary,
  RunReader,
  summarizeRun,
} from "@usine/engine/run-reader";
import type {
  AttemptPhase,
  CapacityWait,
  RunEngine,
  RunStoreError,
  UpgradeDrain,
} from "@usine/engine/engine";
import {
  type TranscriptEntry,
  TranscriptPageQuery,
  TranscriptTailQuery,
} from "@usine/engine/transcript";
import { DateTime, Effect, Match, Option } from "effect";
import {
  AgentFailureView,
  AttemptSummaryView,
  AttemptView,
  AwaitingCiAttemptView,
  HandedOffAttemptView,
  BlockedFailureView,
  CanceledAttemptView,
  ChildSessionBudgetFailureView,
  ConfigurationFailureView,
  MissingLabelsFailureView,
  DefectFailureView,
  FailedAttemptView,
  type FailureView,
  InfraFailureView,
  ProviderCapacityFailureView,
  GitHubPushFailureView,
  LocalWorkerAccess,
  QuestionFailureView,
  RunawayFailureView,
  ProvisionedWorkerAccess,
  SandboxWorkerAccess,
  SshWorkerAccess,
  SucceededAttemptView,
  type WorkerAccess,
} from "@usine/api/run";
import {
  FailedTranscriptView,
  type TranscriptRequest,
  TranscriptPageCursor,
  TranscriptEventView,
  SessionEventPayload,
} from "@usine/api/transcript";
import { TranscriptAttemptNotFoundError } from "./errors.ts";
import { credentialHolderOf } from "../credential-holders.ts";
import type { MachineQuotaWait } from "@usine/api/workers";
import {
  ApprovalView,
  ReconnectionView,
  RunDurationView,
  RunSummaryView,
  RunView,
} from "@usine/api/run";

/** The number of newest rows loaded per Attempt when a drawer opens. */
const COLD_TRANSCRIPT_LIMIT = 500;
/** The maximum rows in one live catch-up response across all Attempts. */
const TAIL_TRANSCRIPT_LIMIT = 500;

export const failureView = (failure: AttemptFailure): FailureView =>
  Match.valueTags(failure, {
    GitHubPushFailure: ({ message }) => GitHubPushFailureView.make({ message }),
    InfraFailure: ({ message }) => InfraFailureView.make({ message }),
    ProviderCapacityFailure: ({ message }) => ProviderCapacityFailureView.make({ message }),
    DefectFailure: ({ message }) => DefectFailureView.make({ message }),
    AgentFailure: ({ message }) => AgentFailureView.make({ message }),
    ConfigurationFailure: ({ agent, harness, model, message }) =>
      ConfigurationFailureView.make({ agent, harness, model, message }),
    MissingLabelsFailure: ({ message }) => MissingLabelsFailureView.make({ message }),
    BlockedFailure: ({ message }) => BlockedFailureView.make({ message }),
    QuestionFailure: ({ question }) => QuestionFailureView.make({ question }),
    RunawayFailure: ({ ceiling }) => RunawayFailureView.make({ ceiling }),
    ChildSessionBudgetFailure: ({ attemptedChildren, maxChildren }) =>
      ChildSessionBudgetFailureView.make({ attemptedChildren, maxChildren }),
  });

const attemptOutcomeView = (
  outcome: AttemptOutcome,
  report: string | null,
  loopOutcome: OutcomeName | null,
) =>
  Match.valueTags(outcome, {
    Succeeded: () => SucceededAttemptView.make({ outcome: loopOutcome }),
    AwaitingCi: () => AwaitingCiAttemptView.make(),
    HandedOff: () => HandedOffAttemptView.make(),
    Failed: ({ failure }) =>
      FailedAttemptView.make({ failure: failureView(failure), report, outcome: loopOutcome }),
    Canceled: () => CanceledAttemptView.make(),
  });

/** How the operator accesses each Worker declared in `usine.yaml`, by name. */
export type WorkerAccesses = ReadonlyMap<WorkerName, WorkerAccess>;

const workerAccess = (worker: ConfigWorker): WorkerAccess => {
  switch (worker.kind) {
    case "local":
      return LocalWorkerAccess.make();
    case "ssh":
      // `usine.yaml` sets a destination for every SSH Worker without a provisioner.
      return Option.match(worker.provisioner, {
        onSome: ({ provider }) => ProvisionedWorkerAccess.make({ provider }),
        onNone: () =>
          SshWorkerAccess.make({
            destination: Option.getOrElse(worker.destination, () =>
              SshDestination.make(worker.name),
            ),
            port: Option.getOrNull(worker.port),
          }),
      });
    case "exe.dev":
      // exe.dev names the VM after the Worker and serves it at `<vm>.exe.xyz` on the default port;
      // `usine.yaml` has no address for it.
      return SshWorkerAccess.make({
        destination: SshDestination.make(`${worker.name}.exe.xyz`),
        port: null,
      });
    case "cloudflare":
      return SandboxWorkerAccess.make();
  }
};

/** Returns how the operator accesses each of `workers`. */
export const workerAccesses = (workers: ReadonlyArray<ConfigWorker>): WorkerAccesses =>
  new Map(workers.map((worker) => [worker.name, workerAccess(worker)]));

/** The Workers declared in `usine.yaml`, as the operator's views of Runs read them. */
export interface DeclaredWorkers {
  /** How the operator accesses each Worker. */
  readonly accesses: WorkerAccesses;
  /** Who holds the credential that each brain's session uses on each Worker. */
  readonly holderOf: CredentialHolderOf;
}

/** Returns the operator's view of the declared `workers`. */
export const declaredWorkers = (workers: ReadonlyArray<ConfigWorker>): DeclaredWorkers => ({
  accesses: workerAccesses(workers),
  holderOf: credentialHolderOf(workers),
});

/**
 * Returns the operator's view of `attempt`, with `report`, the final report it kept, if any, and
 * `outcome`, the Loop outcome applied for that report, if any. An open Attempt whose Run
 * reconnects hasn't resumed after the latest restart, so it has no `reattachedLine`.
 */
const attemptSummaryView = (
  attempt: RunSummary["attempts"][number] | RunSnapshot["attempts"][number],
  workers: WorkerAccesses,
  reconnection: ReconnectionView | null,
  report: string | null = null,
  outcome: OutcomeName | null = null,
): AttemptSummaryView =>
  AttemptSummaryView.make({
    id: attempt.id,
    number: attempt.number,
    worker: attempt.worker,
    workerAccess: workers.get(attempt.worker) ?? null,
    brain: brainView(attempt.brain),
    agent: attempt.agent,
    operatorIntervened: attempt.operatorIntervened,
    startedAt: DateTime.formatIso(attempt.startedAt),
    outcome: Option.match(attempt.outcome, {
      onNone: () => null,
      onSome: (ended) => attemptOutcomeView(ended, report, outcome),
    }),
    endedAt: Option.match(attempt.endedAt, { onNone: () => null, onSome: DateTime.formatIso }),
    salvage: Option.getOrNull(attempt.salvage),
    start: Option.getOrNull(attempt.start),
    reattachedAt: Option.match(attempt.reattachedAt, {
      onNone: () => null,
      onSome: DateTime.formatIso,
    }),
    reattachedLine:
      Option.isNone(attempt.reattachedAt) ||
      (Option.isNone(attempt.outcome) && reconnection?.active === true)
        ? null
        : "Resumed; the command in progress was stopped",
    outOfMemory: Option.getOrNull(attempt.outOfMemory),
  });

/**
 * Returns the time a Run's Attempts worked, with the open Attempt's start in `runningSince`. An
 * Attempt with no recorded end ends at its newest transcript row from `lastRows`.
 */
export const runDuration = (
  attempts: RunSnapshot["attempts"],
  lastRows: ReadonlyMap<RunSnapshot["attempts"][number]["id"], DateTime.Utc>,
): RunDurationView => {
  let endedMillis = 0;
  let unmeasured = 0;
  let runningSince: string | null = null;
  for (const attempt of attempts) {
    if (Option.isNone(attempt.outcome)) {
      runningSince = DateTime.formatIso(attempt.startedAt);
      continue;
    }
    Option.match(
      Option.orElse(attempt.endedAt, () => Option.fromNullishOr(lastRows.get(attempt.id))),
      {
        onNone: () => {
          unmeasured += 1;
        },
        onSome: (endedAt) => {
          endedMillis += Math.max(
            0,
            DateTime.toEpochMillis(endedAt) - DateTime.toEpochMillis(attempt.startedAt),
          );
        },
      },
    );
  }
  return RunDurationView.make({ endedMillis, runningSince, unmeasured });
};

/** Reads the newest transcript row time of each closed Attempt with no recorded end. */
export const readUnrecordedEnds = Effect.fn("Operator.readUnrecordedEnds")(function* (
  runs: RunReader["Service"],
  snapshot: RunSnapshot,
) {
  const unrecorded = snapshot.attempts.filter(
    (attempt) => Option.isSome(attempt.outcome) && Option.isNone(attempt.endedAt),
  );
  const newest = yield* Effect.forEach(
    unrecorded,
    (attempt) =>
      runs
        .transcript(
          TranscriptPageQuery.make({ attemptId: attempt.id, before: Option.none(), limit: 1 }),
        )
        .pipe(Effect.map((rows) => [attempt.id, rows.at(-1)?.receivedAt] as const)),
    { concurrency: 4 },
  );
  return new Map(
    newest.flatMap(([attemptId, receivedAt]) =>
      receivedAt === undefined ? [] : [[attemptId, receivedAt] as const],
    ),
  );
});

/** Reads the Event of each running Run in `summaries`, by Run, for `projectBoard`. */
export const readRunningEvents = Effect.fn("Operator.readRunningEvents")(function* (
  runs: RunReader["Service"],
  summaries: ReadonlyArray<RunSummary>,
) {
  const running = summaries.flatMap(({ run }) => (run.state._tag === "Running" ? [run.id] : []));
  const read = yield* runs.events(running);
  yield* Effect.logDebug("Read the Events of the running Runs", {
    running: running.length,
    events: read.length,
  });
  return new Map(read.map(({ runId, event }) => [runId, event] as const));
});

/** What the engine in this process knows about its Runs besides their stored state. */
export interface EngineWaits {
  readonly upgrade: UpgradeDrain | null;
  readonly capacity: ReadonlyArray<CapacityWait>;
  /** The engine's start, and what its Attempts do now, or null in a process that drives no Run. */
  readonly engine: {
    readonly startedAt: DateTime.Utc;
    readonly phases: ReadonlyMap<RunId, AttemptPhase>;
  } | null;
}

/** The waits of a process that drives no Run, as in setup mode. */
const noEngineWaits: EngineWaits = { upgrade: null, capacity: [], engine: null };

/** Reads the waits of `engine`, or none without an engine. */
export const readEngineWaits = (
  engine: Option.Option<RunEngine["Service"]>,
): Effect.Effect<EngineWaits> =>
  Option.match(engine, {
    onNone: () => Effect.succeed(noEngineWaits),
    onSome: (runs) =>
      Effect.all({
        upgrade: Effect.map(runs.upgradeDrain, Option.getOrNull),
        capacity: runs.capacityWaits,
        engine: Effect.map(runs.attemptPhases, (phases) => ({ startedAt: runs.startedAt, phases })),
      }),
  });

/**
 * Returns the Run's wait for provider capacity: the next try and latest refusal of the capacity
 * group that the engine lists the Run as waiting for, or else its pending capacity retry, with the
 * credential holders of `holderOf`. The engine starts the Run's next Attempt no earlier than the
 * group's next try. While another Run's Attempt tests the group, it starts only after that
 * Attempt's provider answers or the Attempt ends, and before that it needs a Worker slot, so the
 * next try can be past.
 */
const providerRetryOf = (
  snapshot: RunSummary,
  capacity: EngineWaits["capacity"],
  holderOf: CredentialHolderOf,
): Option.Option<ProviderRetry> => {
  const group = capacity.find(({ runIds }) => runIds.includes(snapshot.run.id));
  if (group === undefined || !RunState.isOpen(snapshot.run.state))
    return pendingProviderRetry(snapshot.run.state, snapshot.attempts, holderOf);
  return Option.some(
    ProviderRetry.make({
      nextAttempt: AttemptNumber.make((snapshot.attempts.at(-1)?.number ?? 0) + 1),
      retryAt: group.nextTryAt,
      message: group.message,
      testedByAnotherRun: group.probes.some((runId) => runId !== snapshot.run.id),
    }),
  );
};

/** What the Runs of this process wait for on their Workers, by Run. */
export interface WorkerWaits {
  /** The Runs that wait for a machine because the provider's quota refused one. */
  readonly machines: ReadonlyMap<RunId, MachineQuotaWait>;
  /** The Runs whose Attempt reconnects after a restart. */
  readonly reconnecting: ReadonlyMap<RunId, ReconnectingRun>;
}

/** The waits of a process without Workers. */
export const noWorkerWaits: WorkerWaits = { machines: new Map(), reconnecting: new Map() };

/** Returns the waits of the Runs from the scheduler's status. */
export const workerWaits = (
  provisioning: ReadonlyArray<ProvisioningPause>,
  reconnecting: ReadonlyArray<ReconnectingRun>,
): WorkerWaits => ({
  machines: quotaWaits(provisioning),
  reconnecting: new Map(reconnecting.map((run) => [run.runId, run])),
});

/**
 * Returns how to show a restart of the server on a Run with an open Attempt. An Attempt that an
 * earlier process left open reconnects until this one has its checkout.
 */
const reconnectionOf = (
  { run, attempts }: RunSummary,
  engine: EngineWaits["engine"],
): ReconnectionView | null => {
  const last = attempts.at(-1);
  if (run.state._tag !== "Running" || last === undefined || Option.isSome(last.outcome))
    return null;
  const left = engine !== null && DateTime.isLessThan(last.startedAt, engine.startedAt);
  const phase = engine?.phases.get(run.id);
  return ReconnectionView.make({
    line: "Reconnecting",
    active: left && (phase === undefined || phase === "reattaching"),
  });
};

/**
 * Returns the operator's view of a saved Run. `pausedLoops` gives the paused Loops, `workers` how
 * each Attempt's Worker is accessed and who holds the credential its harness used, and `waits` what
 * the Run waits for on its Worker.
 */
export const runSummaryView = (
  snapshot: RunSummary,
  pausedLoops: ReadonlySet<LoopName>,
  workers: DeclaredWorkers,
  waits: WorkerWaits = noWorkerWaits,
  { upgrade, capacity, engine }: EngineWaits = noEngineWaits,
): RunSummaryView => {
  const open = RunState.isOpen(snapshot.run.state);
  const providerRetry = providerRetryOf(snapshot, capacity, workers.holderOf);
  const reconnecting = waits.reconnecting.get(snapshot.run.id);
  const reconnection = reconnectionOf(snapshot, engine);
  const unresolved = !Option.contains(
    snapshot.resolvedFailureAttemptId,
    snapshot.attempts.at(-1)?.id,
  );
  const fields = {
    id: snapshot.run.id,
    itemKey: snapshot.itemKey,
    loop: snapshot.run.loop,
    repository: snapshot.repository,
    agent: snapshot.agent.name,
    agentBrain: brainView(snapshot.agent.brain),
    state: runStateView(snapshot.run.state),
    handoff: snapshot.run.state._tag === "HandedOff" ? snapshot.run.state : null,
    ciWait: snapshot.run.state._tag === "AwaitingCi" ? snapshot.run.state.handoff : null,
    upgradeWait:
      open && upgrade !== null && upgrade.runIds.includes(snapshot.run.id) ? upgrade.wait : null,
    reconnection,
    providerRetry: Option.getOrNull(providerRetry),
    loopPaused: pausedLoops.has(snapshot.run.loop),
    machineWait: open ? (waits.machines.get(snapshot.run.id) ?? null) : null,
    reconnecting:
      reconnecting === undefined || snapshot.run.state._tag !== "Running"
        ? null
        : coreMessage("run.reconnecting", {
            worker: reconnecting.worker,
            error: reconnecting.error,
          }),
    openedAt: DateTime.formatIso(snapshot.run.openedAt),
    closedAt: Option.match(snapshot.closedAt, { onNone: () => null, onSome: DateTime.formatIso }),
    attempts: snapshot.attempts.map((attempt) =>
      attemptSummaryView(attempt, workers.accesses, reconnection),
    ),
    approvalDecision: Option.getOrNull(snapshot.approvalDecision),
    approval: Option.match(snapshot.approval, {
      onNone: () => null,
      onSome: ({ approvedAt, source }) =>
        ApprovalView.make({
          approvedAt: DateTime.formatIso(approvedAt),
          source: Option.getOrNull(source),
        }),
    }),
    runAgain: Option.getOrNull(snapshot.runAgain),
    pullRequestUrl: snapshot.pullRequestUrl,
    failureUnresolved: snapshot.run.state._tag === "Failed" && unresolved,
    can: runStateCan({
      state: snapshot.run.state,
      unresolved,
      waitingForCapacity: Option.isSome(providerRetry),
    }),
  };
  const { state } = snapshot.run;
  if (!unresolved || state._tag !== "Failed") return RunSummaryView.make(fields);
  if (state.incompleteWorkflowRunIds !== undefined)
    return RunSummaryView.make({
      ...fields,
      incompleteWorkflowRunIds: state.incompleteWorkflowRunIds,
    });
  const pickable = state.pickableOutcomes;
  if (Option.isNone(pickable)) return RunSummaryView.make(fields);
  return RunSummaryView.make({ ...fields, pickableOutcomes: pickable.value });
};

/** Returns the full run and attempt prompts for a detail read. */
export const runView = (
  snapshot: RunSnapshot,
  pausedLoops: ReadonlySet<LoopName>,
  workers: DeclaredWorkers,
  waits: WorkerWaits = noWorkerWaits,
  engine: EngineWaits = noEngineWaits,
  item: RunView["item"] = rawItemRef(snapshot.itemKey),
): RunView => {
  const summary = runSummaryView(summarizeRun(snapshot), pausedLoops, workers, waits, engine);
  return RunView.make({
    ...summary,
    item,
    issues: Option.toArray(snapshot.step.result).flatMap(({ facts }) =>
      facts.filter((fact) => fact._tag === "Issue"),
    ),
    task: snapshot.task,
    resultMessage: Option.match(snapshot.step.result, {
      onNone: () => null,
      onSome: ({ message }) => message,
    }),
    attempts: snapshot.attempts.map((attempt) =>
      AttemptView.make({
        ...attemptSummaryView(
          attempt,
          workers.accesses,
          summary.reconnection,
          Option.getOrNull(Option.map(attempt.result, ({ message }) => message)),
          Option.getOrNull(Option.flatMap(attempt.result, ({ outcome }) => outcome)),
        ),
        task: attempt.task,
      }),
    ),
  });
};

const transcriptPayload = (
  payload: AttemptChannel.OutboundPayload | AttemptChannel.InboundPayload,
) =>
  Match.valueTags(payload, {
    Started: (value) => value,
    SessionEvent: ({ event }) => SessionEventPayload.make({ event: sessionEventView(event) }),
    Final: (value) => value,
    Failed: ({ failure }) => FailedTranscriptView.make({ failure: failureView(failure) }),
    Interrupted: (value) => value,
    Steer: (value) => value,
    Interrupt: (value) => value,
    OperatorMessage: (value) => value,
    Release: (value) => value,
    ReturnAnswer: (value) => value,
    Cancel: (value) => value,
    InterventionApplied: (value) => value,
    InterventionRejected: (value) => value,
    WorkerUnresponsive: (value) => value,
    WorkerResponsive: (value) => value,
  });

/** Returns the view of one transcript row, with attribution and without private failure causes. */
export const transcriptEvent = (entry: TranscriptEntry): TranscriptEventView => {
  const fields = {
    sequence: entry.sequence,
    attemptId: entry.attemptId,
    receivedAt: DateTime.formatIso(entry.receivedAt),
    direction: entry.direction,
    payload: transcriptPayload(entry.envelope.payload),
  };
  if (entry.envelope._tag === "InboundEnvelope" && "target" in entry.envelope) {
    return TranscriptEventView.make({
      ...fields,
      target: entry.envelope.target,
      operator: entry.envelope.operator,
    });
  }
  return TranscriptEventView.make(fields);
};

interface TranscriptRead {
  readonly events: ReadonlyArray<TranscriptEventView>;
  readonly earlier: ReadonlyArray<TranscriptPageCursor>;
}

const sortedEvents = (
  entries: ReadonlyArray<TranscriptEntry>,
): ReadonlyArray<TranscriptEventView> =>
  [...entries].sort((left, right) => left.sequence - right.sequence).map(transcriptEvent);

const readPage = Effect.fn("Operator.readTranscriptPage")(function* (
  runs: RunReader["Service"],
  attemptId: RunSnapshot["attempts"][number]["id"],
  before: Option.Option<TranscriptPageCursor["before"]>,
) {
  yield* Effect.annotateCurrentSpan({
    attemptId,
    before: Option.getOrNull(before),
  });
  const entries = yield* runs.transcript(
    TranscriptPageQuery.make({
      attemptId,
      before,
      limit: COLD_TRANSCRIPT_LIMIT + 1,
    }),
  );
  const hasEarlier = entries.length > COLD_TRANSCRIPT_LIMIT;
  const visible = hasEarlier ? entries.slice(1) : entries;
  const first = visible[0];
  yield* Effect.logDebug("Read operator transcript page", {
    attemptId,
    before: Option.getOrNull(before),
    returned: visible.length,
    hasEarlier,
  });
  return {
    events: sortedEvents(visible),
    earlier:
      hasEarlier && first !== undefined
        ? [TranscriptPageCursor.make({ attemptId, before: first.sequence })]
        : [],
  };
});

export const readTranscript: (
  runs: RunReader["Service"],
  snapshot: RunSnapshot,
  request: TranscriptRequest,
) => Effect.Effect<TranscriptRead, RunStoreError | TranscriptAttemptNotFoundError> = Effect.fn(
  "Operator.readTranscript",
)(function* (runs: RunReader["Service"], snapshot: RunSnapshot, request: TranscriptRequest) {
  yield* Effect.annotateCurrentSpan({ runId: snapshot.run.id, request: request._tag });
  const read = yield* Match.valueTags(request, {
    ColdTranscriptRequest: () =>
      Effect.forEach(snapshot.attempts, (attempt) => readPage(runs, attempt.id, Option.none()), {
        concurrency: 4,
      }).pipe(
        Effect.map((pages) => ({
          events: pages
            .flatMap(({ events }) => events)
            .sort((left, right) => left.sequence - right.sequence),
          earlier: pages.flatMap(({ earlier }) => earlier),
        })),
      ),
    TailTranscriptRequest: ({ after }) =>
      Effect.forEach(
        snapshot.attempts,
        (attempt) =>
          runs.transcript(
            TranscriptTailQuery.make({
              attemptId: attempt.id,
              after,
              limit: TAIL_TRANSCRIPT_LIMIT,
            }),
          ),
        { concurrency: 4 },
      ).pipe(
        Effect.map((entries) => ({
          events: sortedEvents(entries.flat()).slice(0, TAIL_TRANSCRIPT_LIMIT),
          earlier: [],
        })),
      ),
    EarlierTranscriptRequest: ({ attemptId, before }) => {
      if (!snapshot.attempts.some((attempt) => attempt.id === attemptId)) {
        return TranscriptAttemptNotFoundError.make({ runId: snapshot.run.id, attemptId });
      }
      return readPage(runs, attemptId, Option.some(before));
    },
  });
  yield* Effect.logDebug("Read operator transcript", {
    runId: snapshot.run.id,
    request: request._tag,
    events: read.events.length,
    earlier: read.earlier.length,
  });
  return read;
});
