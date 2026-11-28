import type { WorkerPreflightView } from "@usine/orchestrator/operator";
import { requestActor } from "@usine/core/operator";
import {
  AttentionAcknowledgement,
  type AttentionAcknowledgements,
  type AttentionKey,
} from "@usine/engine/attention";
import { LoopName } from "@usine/core/loop";
import { CycleBudgetAskId } from "@usine/core/cycle-budget";
import { AttemptId } from "@usine/core/attempt";
import type { TranscriptSequence } from "@usine/engine/transcript";
import { RunId } from "@usine/core/run";
import { AgentName } from "@usine/core/agent";
import type { RunAgainResult } from "@usine/engine/engine";
import type { CurrentInstance } from "@usine/orchestrator/current-instance";
import type { WorkerName } from "@usine/core/worker";
import {
  type BoardMove,
  type CallScopeTarget,
  type ResolvedCall,
  type ConfigurationView,
  type DeskView,
  type FactoryOverview,
  NeedsSetupOverview,
  attentionAudiences,
  type RunDetailView,
  type RunGitHubChangesView,
  type CycleBudgetResetView,
  type TranscriptRequest,
  type Operator,
  type OperatorError,
  type OperatorObservation,
  type EditAndRetry,
  type SessionIntervention,
  type RunStatisticsView,
  type StatisticsView,
  type StatisticsWindow,
  type ItemEntryCursor,
  type RunBriefView,
  type RunTextPageView,
  type RunTextPart,
  type RunTranscriptPageView,
  type ItemView,
  type TaskReadDepth,
  type TaskView,
} from "@usine/orchestrator/operator";
import type { ItemNumber } from "@usine/core/item";
import type { RepositoryName } from "@usine/core/repository";
import { type Brand, Context, DateTime, Effect, Layer, Option, Schema } from "effect";

export class BackendUnavailableError extends Schema.TaggedError<
  BackendUnavailableError,
  Brand.Brand<"@usine/server/backend/BackendUnavailableError">
>("@usine/server/BackendUnavailableError")("BackendUnavailableError", {
  message: Schema.String,
}) {}

export type BackendError = OperatorError | BackendUnavailableError;

export class FactoryBackend extends Context.Service<
  FactoryBackend,
  {
    readonly overview: Effect.Effect<FactoryOverview, BackendError>;
    readonly detail: (
      runId: RunId,
      request: TranscriptRequest,
    ) => Effect.Effect<RunDetailView, BackendError>;
    readonly brief: (runId: RunId) => Effect.Effect<RunBriefView, BackendError>;
    readonly runText: (
      runId: RunId,
      part: RunTextPart,
      attempt: Option.Option<AttemptId>,
      offset: number,
    ) => Effect.Effect<RunTextPageView, BackendError>;
    readonly transcriptPage: (
      runId: RunId,
      attempt: Option.Option<AttemptId>,
      before: Option.Option<TranscriptSequence>,
      offset: number,
    ) => Effect.Effect<RunTranscriptPageView, BackendError>;
    readonly githubChanges: (runId: RunId) => Effect.Effect<RunGitHubChangesView, BackendError>;
    readonly approve: (runId: RunId) => Effect.Effect<void, BackendError>;
    readonly dismissNeed: (key: AttentionKey) => Effect.Effect<void, BackendError>;
    readonly undoDismissNeed: (key: AttentionKey) => Effect.Effect<void, BackendError>;
    readonly resetCycleBudget: (
      askId: CycleBudgetAskId,
    ) => Effect.Effect<CycleBudgetResetView, BackendError>;
    readonly resolveFailure: (
      runId: RunId,
      attemptId: AttemptId,
    ) => Effect.Effect<void, BackendError>;
    readonly applyCiLabels: (
      runId: RunId,
      attemptId: AttemptId,
    ) => Effect.Effect<void, BackendError>;
    readonly retry: (runId: RunId) => Effect.Effect<void, BackendError>;
    readonly agents: Effect.Effect<ReadonlyArray<AgentName>, BackendError>;
    readonly editAndRetry: (runId: RunId, edit: EditAndRetry) => Effect.Effect<void, BackendError>;
    readonly runAgain: (
      runId: RunId,
      edit: EditAndRetry,
    ) => Effect.Effect<RunAgainResult, BackendError>;
    readonly intervene: (
      runId: RunId,
      input: SessionIntervention,
    ) => Effect.Effect<void, BackendError>;
    readonly cancel: (runId: RunId) => Effect.Effect<void, BackendError>;
    /**
     * Returns `target` as the operation will resolve it, and the scope that a call on it checks
     * its permission on. Fails with `AccessDenied` when the request can't read that scope.
     */
    readonly callScope: (target: CallScopeTarget) => Effect.Effect<ResolvedCall, BackendError>;
    readonly runWorkerPreflight: (
      worker: WorkerName,
    ) => Effect.Effect<WorkerPreflightView, BackendError>;
    readonly discardLeftovers: (worker: WorkerName) => Effect.Effect<void, BackendError>;
    readonly moveBoardItem: (move: BoardMove) => Effect.Effect<void, BackendError>;
    readonly pause: (loop: LoopName) => Effect.Effect<void, BackendError>;
    readonly unpause: (loop: LoopName) => Effect.Effect<void, BackendError>;

    readonly task: (
      repository: RepositoryName,
      item: ItemNumber,
      depth: TaskReadDepth,
    ) => Effect.Effect<TaskView, BackendError>;
    readonly item: (
      repository: RepositoryName,
      item: ItemNumber,
      cursor: ItemEntryCursor,
    ) => Effect.Effect<ItemView, BackendError>;
    readonly configuration: Effect.Effect<ConfigurationView, BackendError>;
    readonly desk: Effect.Effect<DeskView, BackendError>;
    readonly statistics: (window: StatisticsWindow) => Effect.Effect<StatisticsView, BackendError>;
    readonly runStatistics: (
      window: StatisticsWindow,
    ) => Effect.Effect<RunStatisticsView, BackendError>;
  }
>()("@usine/server/backend/FactoryBackend") {}

type BackendInstance = Pick<CurrentInstance["Service"], "get">;

/** Provides the backend of a running factory, which reads the current instance on each request. */
export const liveBackendLayer = (operator: Operator["Service"]): Layer.Layer<FactoryBackend> =>
  Layer.succeed(FactoryBackend)({
    overview: operator.overview,
    detail: operator.detail,
    brief: operator.brief,
    runText: operator.runText,
    transcriptPage: operator.transcriptPage,
    githubChanges: operator.githubChanges,
    approve: operator.approve,
    dismissNeed: operator.dismissNeed,
    undoDismissNeed: operator.undoDismissNeed,
    resetCycleBudget: operator.resetCycleBudget,
    retry: operator.retry,
    resolveFailure: operator.resolveFailure,
    applyCiLabels: operator.applyCiLabels,
    agents: operator.agents,
    editAndRetry: operator.editAndRetry,
    runAgain: operator.runAgain,
    intervene: operator.intervene,
    cancel: operator.cancel,
    callScope: operator.callScope,
    runWorkerPreflight: operator.runWorkerPreflight,
    discardLeftovers: operator.discardLeftovers,
    moveBoardItem: operator.moveBoardItem,
    pause: operator.pause,
    unpause: operator.unpause,
    task: operator.task,
    item: operator.item,
    configuration: operator.configuration,
    desk: operator.desk,
    statistics: operator.statistics,
    runStatistics: operator.runStatistics,
  });

/**
 * Provides observation, configuration, and attention acknowledgements during setup. Run
 * actions fail with `BackendUnavailableError`.
 */
export const needsSetupBackendLayer = (
  instances: BackendInstance,
  errorTag: string,
  observation: OperatorObservation["Service"],
  acknowledgements: AttentionAcknowledgements["Service"],
): Layer.Layer<FactoryBackend> => {
  const unavailable = BackendUnavailableError.make({
    message: "The GitHub App is not set up. Set it up to use operator actions.",
  });
  const overview = observation.overview.pipe(
    Effect.map(({ projects, loops, needsYou, dismissedNeeds }) =>
      NeedsSetupOverview.make({ errorTag, projects, loops, needsYou, dismissedNeeds }),
    ),
  );
  const fail = () => Effect.fail(unavailable);
  return Layer.succeed(FactoryBackend)({
    overview,
    detail: observation.detail,
    brief: observation.brief,
    runText: observation.runText,
    transcriptPage: observation.transcriptPage,
    githubChanges: fail,
    approve: fail,
    resetCycleBudget: fail,
    dismissNeed: Effect.fn("FactoryBackend.dismissNeed")(function* (key) {
      yield* Effect.annotateCurrentSpan({ needId: key.id });
      const instance = yield* instances.get;

      yield* acknowledgements.dismiss(
        AttentionAcknowledgement.make({
          ...key,
          dismissedBy: yield* requestActor(instance.config.operator),
          dismissedAt: yield* DateTime.now,
        }),
        attentionAudiences(key),
      );
    }),
    undoDismissNeed: (key) => acknowledgements.undo(key, attentionAudiences(key)),
    retry: fail,
    resolveFailure: fail,
    applyCiLabels: fail,
    agents: observation.agents,
    editAndRetry: fail,
    runAgain: fail,
    intervene: fail,
    cancel: fail,
    callScope: fail,
    runWorkerPreflight: fail,
    discardLeftovers: fail,
    moveBoardItem: fail,
    pause: fail,
    unpause: fail,

    task: observation.task,
    item: observation.item,
    configuration: observation.configuration,
    desk: observation.desk,
    statistics: observation.statistics,
    runStatistics: observation.runStatistics,
  });
};
