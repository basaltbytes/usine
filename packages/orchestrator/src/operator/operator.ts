import type { WorkflowRerun, WorkflowRerunRefusedError } from "@usine/core/ci";
import type { EffectRefusedError } from "@usine/core/effect";
import { EffectRunner, type EffectNotRetryable } from "@usine/engine/effects";
import { CodeHost } from "@usine/executor";
import { jsonKey } from "@usine/core/json-key";
import {
  AccessDenied,
  InstanceScope,
  RequestPermissions,
  requirePermission,
} from "@usine/core/access";
import { filterOverview, loopScope, repositoryScope } from "./access.ts";
import type { Caller, Viewer } from "./can.ts";
import {
  type SameTargetErrors,
  type TargetErrors,
  type WriteInputs,
  type WriteOperation,
  type WriteRequest,
  type WriteTargets,
} from "./operations/declarations.ts";
export {
  isWriteOperation,
  type WriteInputs,
  type WriteOperation,
  type WriteRequest,
} from "./operations/declarations.ts";
import {
  authorizeWrite,
  type CallTargetNotFoundError,
  readableTargets,
  resolveWriteRequest,
  type WriteResolution,
} from "./operations/resolution.ts";
export {
  type CallResolution,
  CallRefusedError,
  CallTargetNotFoundError,
  type WriteResolution,
} from "./operations/resolution.ts";
export {
  type ConfigurationOperation,
  type ConfigurationRequest,
  type ConfigurationResolution,
  isConfigurationOperation,
} from "./configuration/declarations.ts";
import { ExpressionEngine } from "@usine/expression/expression-engine";
import { type ApprovalNotesFor, approvalFor, noApprovalNotes } from "../approval.ts";
import { workerPreflightView } from "./configuration/projection.ts";
import { WorkerPreflightView } from "@usine/api/configuration";
import type { AccessInspectionError } from "@usine/github/diagnosis";
import { GitHubAccess } from "../github-access/github-access.ts";
import { gitHubAccessView } from "./github-access/projection.ts";
import { GitHubAccessView } from "@usine/api/github";
import { CiMonitor, type CiNotPassedError } from "../ci/ci.ts";
import type { ConfigurationStoreError } from "@usine/config/configuration";
import { boardRepositories, resolveLoopName } from "@usine/config/project";
import { requestActor } from "@usine/core/operator";
import {
  AttentionAcknowledgements,
  AttentionAcknowledgement,
  type AttentionKey,
} from "@usine/engine/attention";
import { attentionAudiences, taskNeedsAttention } from "./attention.ts";
import { TranscriptSequence } from "@usine/engine/transcript";
import { BillingPools } from "@usine/core/agent/pool";
import { AttemptContext, AttemptId } from "@usine/core/attempt";
import { Intervention } from "@usine/core/attempt/channel";
import type { LoadedInstance } from "@usine/config/instance";
import { AgentName } from "@usine/core/agent";
import { CurrentInstance } from "../current-instance/current-instance.ts";
import { OperatorConfiguration } from "./configuration/configuration.ts";
import type { ConfigurationView, PluginPreflightView, PluginsView } from "@usine/api/configuration";
import { Event, DedupKey, EventId } from "@usine/core/event";
import { CycleBudgetAskId } from "@usine/core/cycle-budget";
import { BoardMoveRecord, BoardMoves } from "@usine/engine/board-moves";
import { CycleBudgets, CycleBudgetResetRejectedError } from "@usine/engine/cycle-budget";
import { LoopName, type OutcomeName } from "@usine/core/loop";
import { RunId } from "@usine/core/run";
import { ApprovalSource } from "@usine/core/run/approval";
import type { WorkerName } from "@usine/core/worker";
import type { PluginName } from "@usine/core/plugin";
import { type GitHubItemNumber } from "@usine/github/item";
import {
  RetryRequest,
  RunAgainRequest,
  type RunAgainResult,
  RunEngine,
  type EnginePersistenceError,
  type LeftoversDiscardRejectedError,
  type RunEngineError,
  RunOperationRejectedError,
  type RunStoreError,
} from "@usine/engine/engine";
import { type ItemProjection, ItemProjectionReader } from "@usine/engine/item-projection";
import { LoopControl, type LoopRuntimeState } from "@usine/engine/loop-control";
import { LoopSubscriptions } from "@usine/engine/loop-subscriptions";
import { RunReader } from "@usine/engine/run-reader";
import { RepositoryLabelProjectionReader } from "@usine/engine/repository-label-projection";
import { GitHubItemWriter } from "@usine/github/item-writer";
import {
  canonicalRepositoryName,
  type RepositoryName,
  type CommitSha,
} from "@usine/core/repository";
import type {
  PullRequestMerge,
  PullRequestMergeCheckView,
  PullRequestMergedView,
} from "@usine/api/task";
import { type MergeCheckError, type MergeError, PullRequestMerger } from "./merge/merger.ts";
export { type MergeCheckError, type MergeError, PullRequestMerger } from "./merge/merger.ts";
import type { GitHubError } from "@usine/github/identity";
import { Context, DateTime, Effect, Exit, Layer, Match, Option, Result } from "effect";
import { readBoardItems } from "../board/selection.ts";
import { projectedItem, pullRequestSource } from "../board/items.ts";
import type { ItemEntryCursor, ItemView } from "@usine/api/task";
import { itemPage } from "./item/projection.ts";
import { labelMutationForBoardMove, projectBoard } from "../board/projection.ts";
import { LoopMatches } from "../loop-matches.ts";
import { TriggerSources } from "../plugins/supervisor.ts";
import { loadedOperations, PluginOperations } from "../plugins/operations/operations.ts";
import { subscribedLoop } from "../plugins/intake/intake.ts";
import { GitHubBackoff } from "../github-client/backoff.ts";
import { RefreshHint } from "@usine/plugin/source";
import { cycleLimitOf } from "../trigger-submission.ts";
import { CycleBudgetResetView } from "@usine/api/needs";
import type { BoardMove } from "@usine/api/board";
import {
  type BoardItemNotFoundError,
  BoardItemNotFoundError as BoardItemNotFound,
  type BoardLaneNotFoundError,
  BoardLaneNotFoundError as BoardLaneNotFound,
  type BoardLaneReadOnlyError,
  BoardLaneReadOnlyError as BoardLaneReadOnly,
  type BoardProjectNotFoundError,
  BoardProjectNotFoundError as BoardProjectNotFound,
} from "./errors.ts";
import type { TranscriptRequest } from "@usine/api/transcript";
import { TranscriptAttemptNotFoundError } from "./errors.ts";
import {
  RunBriefView,
  type RunTextPart,
  RunTextPageView,
  RunTranscriptPageView,
} from "@usine/api/run";
import type { StepOutputNotFoundError } from "./errors.ts";
import type { CompressedStepOutput, StepOutputPrunedError } from "@usine/engine/step-outputs";
import type { StepOutputName } from "@usine/core/step/output";
import { type FactoryOverview, NeedsSetupOverview, ReadyOverview } from "@usine/api/overview";
import { BackendUnavailableError } from "./setup.ts";
import { RunDetailView, EditAndRetry, SessionIntervention } from "@usine/api/run";
import { LoopNotFoundError, type PluginNotFoundError, RosterAgentNotFoundError } from "./errors.ts";
import { OperatorPlugins } from "./plugins/plugins.ts";
export { OperatorPlugins } from "./plugins/plugins.ts";
import { readRunningEvents, runSummaryView, declaredWorkers } from "./projection.ts";
import { RunUsageReader } from "./usage/usage.ts";
import { RunGitHubChanges, type RunGitHubChangesError } from "./github-changes/github-changes.ts";
import type { RunGitHubChangesView } from "@usine/api/run";
import { TaskReader } from "./task/task.ts";
import { TaskSummaryView, TaskView } from "@usine/api/task";
import type { TaskReadError } from "./errors.ts";
import { OperatorDesk } from "./desk/desk.ts";
import type { DeskView } from "@usine/api/desk";
import { OperatorStatistics } from "./statistics/statistics.ts";
import type { RunStatisticsView, StatisticsView, StatisticsWindow } from "@usine/api/statistics";
import { WorkerStatus, type WorkerPreflightRejectedError } from "../worker-status.ts";

import { OverviewReader } from "./overview/overview.ts";
import {
  WalkthroughReviews,
  type WalkthroughStampMismatchError,
} from "./walkthrough-review/walkthrough-review.ts";
export { WalkthroughStampMismatchError } from "./walkthrough-review/walkthrough-review.ts";
import type { WalkthroughReviewStoreError } from "../walkthrough-review/store.ts";
import type { WalkthroughReviewState } from "@usine/api/operator";
import { RunPages } from "./run-pages/run-pages.ts";
/** A refused board move, failed label write, or failure to read or record the move. */
export type BoardMoveError =
  | AccessDenied
  | BoardItemNotFoundError
  | BoardLaneNotFoundError
  | BoardLaneReadOnlyError
  | BoardProjectNotFoundError
  | BackendUnavailableError
  | EnginePersistenceError
  | RunStoreError
  | GitHubError;
/** A failure to observe or change runs, tasks, loop state, or operator acknowledgements. */
export type OperatorError =
  | AccessDenied
  | MergeError
  | EffectNotRetryable
  | EffectRefusedError
  | WorkflowRerunRefusedError
  | CiNotPassedError
  | WorkerPreflightRejectedError
  | LoopNotFoundError
  | PluginNotFoundError
  | RosterAgentNotFoundError
  | RunEngineError
  | LeftoversDiscardRejectedError
  | TranscriptAttemptNotFoundError
  | StepOutputNotFoundError
  | StepOutputPrunedError
  | BoardMoveError
  | CycleBudgetResetRejectedError
  | RunGitHubChangesError
  | ConfigurationStoreError
  | BackendUnavailableError
  | WalkthroughReviewStoreError
  | WalkthroughStampMismatchError;
/** What each lookup of a write member's target fails with. */
interface ExecutingTargetErrors {
  readonly run: RunStoreError;
  readonly repository: never;
  readonly loop: LoopNotFoundError;
  readonly cycleBudgetAsk: EnginePersistenceError;
}
/** A failure to read or save a member's walkthrough review marks. */
export type WalkthroughReviewError =
  | AccessDenied
  | StepOutputNotFoundError
  | RunStoreError
  | WalkthroughReviewStoreError;
/** A failure to read stored operator views or locate a requested transcript attempt. */
export type OperatorObservationError =
  | AccessDenied
  | RunStoreError
  | TranscriptAttemptNotFoundError
  | ConfigurationStoreError;

const makeOperatorObservation = Effect.gen(function* () {
  const itemReader = yield* ItemProjectionReader;
  const { read: overview } = yield* OverviewReader;
  const pages = yield* RunPages;

  const tasks = yield* TaskReader;
  const { desk } = yield* OperatorDesk;
  const { statistics, runStatistics } = yield* OperatorStatistics;
  const configuration = yield* OperatorConfiguration;
  const instances = yield* CurrentInstance;
  const reviews = yield* WalkthroughReviews;
  const loadedPlugins = yield* Effect.serviceOption(PluginOperations);
  const pluginOperations = loadedOperations(loadedPlugins);
  const plugins = yield* OperatorPlugins;

  const taskSummary = Effect.fn("Operator.taskSummary")(function* (
    repository: RepositoryName,
    item: GitHubItemNumber,
  ) {
    const instance = yield* instances.get;
    yield* Effect.annotateCurrentSpan({ repository, item });
    yield* requirePermission("read", repositoryScope(instance, repository));
    const [view, current] = yield* Effect.all(
      [tasks.summary(instance, repository, item), overview(instance)],
      { concurrency: "unbounded" },
    );
    return TaskSummaryView.make({
      ...view,
      needsYou: taskNeedsAttention(view, current.needsYou),
    });
  });
  const task = Effect.fn("Operator.task")(function* (
    repository: RepositoryName,
    item: GitHubItemNumber,
  ) {
    const instance = yield* instances.get;
    yield* Effect.annotateCurrentSpan({ repository, item });
    yield* requirePermission("read", repositoryScope(instance, repository));
    const [view, current] = yield* Effect.all(
      [tasks.read(instance, repository, item), overview(instance)],
      { concurrency: "unbounded" },
    );
    return TaskView.make({ ...view, needsYou: taskNeedsAttention(view, current.needsYou) });
  });
  const item = Effect.fn("Operator.item")(function* (
    repository: RepositoryName,
    number: GitHubItemNumber,
    cursor: ItemEntryCursor,
  ) {
    const instance = yield* instances.get;
    yield* Effect.annotateCurrentSpan({ repository, item: number, ...cursor });
    yield* requirePermission("read", repositoryScope(instance, repository));
    const current = yield* overview(instance);
    const canonical = canonicalRepositoryName(repository);
    const project = current.projects.find((project) =>
      [project.repository, ...project.repositories].some(
        (name) => canonicalRepositoryName(name) === canonical,
      ),
    );
    if (project === undefined) {
      yield* Effect.logInfo("Item read refused; the repository is not a registered Project", {
        repository,
        item: number,
      });
      return yield* BoardProjectNotFound.make({ repository });
    }
    const link = project.board.lanes
      .flatMap(({ items }) => items)
      .filter((task) => canonicalRepositoryName(task.repository) === canonical)
      .flatMap((task) => task.items)
      .find((link) => link.number === number);
    const stored =
      link === undefined ? Option.none<ItemProjection>() : yield* itemReader.get(link.itemKey);
    if (Option.isNone(stored)) {
      yield* Effect.logInfo("Item read found no stored Item on the Board", {
        repository,
        item: number,
        onBoard: link !== undefined,
      });
      return yield* BoardItemNotFound.make({ repository, item: number });
    }
    const projected = yield* Effect.result(projectedItem(repository, stored.value));
    if (Result.isFailure(projected)) {
      yield* Effect.logError("Stored Item payload doesn't decode; the Item can't be read", {
        repository,
        item: number,
        message: projected.failure.message,
      });
      return yield* BoardItemNotFound.make({ repository, item: number });
    }
    const view = itemPage(repository, stored.value, projected.success, cursor);
    yield* Effect.logDebug("Read an Item", {
      repository,
      item: number,
      entries: view.entries.length,
      entriesTotal: view.entriesTotal,
      omitted: view.omitted,
      next: view.next,
    });
    return view;
  });

  const viewer = Effect.fn("Operator.viewer")(function* (caller: Caller) {
    const instance = yield* instances.get;
    const grants = yield* RequestPermissions;
    return { ...caller, grants, instance, pluginOperations } satisfies Viewer;
  });

  return {
    overview: Effect.flatMap(instances.get, (instance) =>
      overview(instance).pipe(Effect.flatMap((view) => filterOverview(instance, view))),
    ),
    viewer,
    detail: (runId: RunId, request?: TranscriptRequest) =>
      Effect.flatMap(instances.get, (instance) => pages.detail(instance, runId, request)),
    brief: (runId: RunId) =>
      Effect.flatMap(instances.get, (instance) => pages.brief(instance, runId)),
    runText: (runId: RunId, part: RunTextPart, attempt: Option.Option<AttemptId>, offset: number) =>
      Effect.flatMap(instances.get, (instance) =>
        pages.runText(instance, runId, part, attempt, offset),
      ),
    transcriptPage: (
      runId: RunId,
      attempt: Option.Option<AttemptId>,
      before: Option.Option<TranscriptSequence>,
      offset: number,
    ) =>
      Effect.flatMap(instances.get, (instance) =>
        pages.transcriptPage(instance, runId, attempt, before, offset),
      ),
    runOutput: (runId: RunId, name: StepOutputName) =>
      Effect.flatMap(instances.get, (instance) => pages.output(instance, runId, name)),
    walkthroughReview: (runId: RunId, name: StepOutputName) =>
      Effect.flatMap(instances.get, (instance) => reviews.walkthroughReview(instance, runId, name)),
    saveWalkthroughReview: (runId: RunId, name: StepOutputName, state: WalkthroughReviewState) =>
      Effect.flatMap(instances.get, (instance) =>
        reviews.saveWalkthroughReview(instance, runId, name, state),
      ),
    taskSummary,
    task,
    item,
    desk: Effect.flatMap(instances.get, desk),
    statistics: (window: StatisticsWindow) =>
      Effect.flatMap(instances.get, (instance) => statistics(instance, window)),
    runStatistics: (window: StatisticsWindow) =>
      Effect.flatMap(instances.get, (instance) => runStatistics(instance, window)),
    configuration: Effect.flatMap(instances.get, configuration.view),
    plugins: plugins.view,
    agents: Effect.map(instances.get, ({ agents }) => agents.map(({ name }) => name)),
  } as const;
});

/**
 * The read-only operator surface, which needs no trigger execution. Each call reads the current
 * instance once, at its start.
 */
export class OperatorObservation extends Context.Service<
  OperatorObservation,
  {
    /**
     * Builds the instance's Projects, Boards, Runs, and items needing operator attention. The
     * result is cached until the projection revision or instance changes, except for running
     * Attempts' token usage.
     */
    readonly overview: Effect.Effect<ReadyOverview, OperatorObservationError>;
    /**
     * Returns the member who reads a response through `caller`: their grants and the instance,
     * which the `personal*` functions of `can.ts` read to answer each `can` for them.
     */
    readonly viewer: (caller: Caller) => Effect.Effect<Viewer>;
    /**
     * Reads one Run and a bounded transcript page, where `request` selects the latest, newer, or
     * earlier activity.
     */
    readonly detail: (
      runId: RunId,
      request?: TranscriptRequest,
    ) => Effect.Effect<RunDetailView, OperatorObservationError>;

    /**
     * Reads the Task that contains Item `item` of `repository`, with its Items and saved Runs.
     * Fails if the Item isn't among the Board's newest Items.
     */
    readonly taskSummary: (
      repository: RepositoryName,
      item: GitHubItemNumber,
    ) => Effect.Effect<TaskSummaryView, TaskReadError | AccessDenied>;
    /**
     * Reads the Task that contains Item `item` of `repository`, with its Items, its saved Runs, and
     * their results: comments, reviews, commit ranges, and step outputs. Fails as `taskSummary`
     * does.
     */
    readonly task: (
      repository: RepositoryName,
      item: GitHubItemNumber,
    ) => Effect.Effect<TaskView, TaskReadError | AccessDenied>;
    /**
     * Reads the Run without its event payload and transcript, with the beginnings of its task
     * prompt, result message, and newest kept report.
     */
    readonly brief: (runId: RunId) => Effect.Effect<RunBriefView, OperatorObservationError>;
    /**
     * Reads the page of one of the Run's texts from `offset`. For `report`, reads the report of
     * `attempt`, or of the newest Attempt that kept one.
     */
    readonly runText: (
      runId: RunId,
      part: RunTextPart,
      attempt: Option.Option<AttemptId>,
      offset: number,
    ) => Effect.Effect<RunTextPageView, OperatorObservationError>;
    /**
     * Reads a page of `attempt`'s transcript, or the newest Attempt's, newest entry first: from the
     * newest entry before `before`, starting `offset` into that entry's text.
     */
    readonly transcriptPage: (
      runId: RunId,
      attempt: Option.Option<AttemptId>,
      before: Option.Option<TranscriptSequence>,
      offset: number,
    ) => Effect.Effect<RunTranscriptPageView, OperatorObservationError>;
    /**
     * Reads output `name` of the Run's newest succeeded Attempt that stored one, with its gzip
     * body. Fails with `StepOutputNotFoundError` too when the caller can't read the Run, so the
     * answer doesn't reveal Runs of other Projects, and with `StepOutputPrunedError` when
     * retention deleted the body.
     */
    readonly runOutput: (
      runId: RunId,
      name: StepOutputName,
    ) => Effect.Effect<
      CompressedStepOutput,
      StepOutputNotFoundError | StepOutputPrunedError | RunStoreError
    >;
    /**
     * Reads the calling member's review marks on output `name` of the Run, or `None` when they
     * saved none. Fails as `runOutput` does when the caller can't read the output, and with
     * `AccessDenied` for a credential without a member.
     */
    readonly walkthroughReview: (
      runId: RunId,
      name: StepOutputName,
    ) => Effect.Effect<Option.Option<WalkthroughReviewState>, WalkthroughReviewError>;
    /**
     * Replaces the calling member's review marks on output `name` of the Run with `state`. Fails
     * with `WalkthroughStampMismatchError` when `state.stamp` isn't the `commit` of the output's
     * walkthrough content, with `StepOutputPrunedError` when retention removed it, and otherwise as `walkthroughReview` does.
     */
    readonly saveWalkthroughReview: (
      runId: RunId,
      name: StepOutputName,
      state: WalkthroughReviewState,
    ) => Effect.Effect<
      void,
      WalkthroughReviewError | WalkthroughStampMismatchError | StepOutputPrunedError
    >;
    /**
     * Reads Item `item` of `repository` as polling last stored it, with the page of its body,
     * comments, and reviews from `cursor`. Fails if the Item isn't on its Project's Board.
     */
    readonly item: (
      repository: RepositoryName,
      item: GitHubItemNumber,
      cursor: ItemEntryCursor,
    ) => Effect.Effect<ItemView, OperatorObservationError | TaskReadError>;
    /**
     * Builds the instance's desk: running Attempts, matched Items with no running Attempt, recently
     * closed Runs, Worker slots and preflights, and poll times.
     */
    readonly desk: Effect.Effect<DeskView, OperatorObservationError>;
    /**
     * Computes the tasks done in `window`: their count and duration from first Run to merge, the
     * split of that time and of their tokens by Loop, the first-time-right share, and the operator
     * actions per task.
     */
    readonly statistics: (
      window: StatisticsWindow,
    ) => Effect.Effect<StatisticsView, OperatorObservationError>;
    /**
     * Computes how the Runs went in `window`: closed Runs by outcome, Loop, Agent, and brain, with
     * time, tokens, and cost, and the throughput, Worker, retry, and Needs attention measures.
     */
    readonly runStatistics: (
      window: StatisticsWindow,
    ) => Effect.Effect<RunStatisticsView, OperatorObservationError>;
    /** Builds the instance's configuration view with runtime state. */
    readonly configuration: Effect.Effect<ConfigurationView, EnginePersistenceError>;
    /**
     * Lists the plugins as the server loaded them, with their manifests, whether each runs, and
     * its last preflight; no plugin for a member who isn't instance admin.
     */
    readonly plugins: Effect.Effect<PluginsView>;
    /** Lists the names of the instance's Agents. */
    readonly agents: Effect.Effect<ReadonlyArray<AgentName>>;
  }
>()("@usine/orchestrator/operator/operator/OperatorObservation") {
  /**
   * Provides read-only operator views from stored runs, configuration, trigger status, and worker
   * status, and members' walkthrough review marks from `WalkthroughReviewStore`.
   */
  static readonly layer = Layer.effect(OperatorObservation, makeOperatorObservation).pipe(
    Layer.provide(
      Layer.mergeAll(
        TaskReader.layer,
        OperatorDesk.layer,
        OperatorConfiguration.layer,
        OverviewReader.layer.pipe(
          Layer.provide(Layer.mergeAll(RunUsageReader.layer, LoopMatches.layer)),
        ),
        // The Run pages and statistics share the overview's usage reader, so each ended Attempt's
        // reports are read once. Walkthrough reviews find their output through the Run pages.
        WalkthroughReviews.layer.pipe(
          Layer.provideMerge(RunPages.layer.pipe(Layer.provide(RunUsageReader.layer))),
        ),
        OperatorStatistics.layer.pipe(Layer.provide(RunUsageReader.layer)),
        OperatorPlugins.layer,
      ),
    ),
  );
}

/** Returns the project-qualified name of `loop`, which may be a short name while it is unique. */
const resolveLoop = (instance: LoadedInstance, loop: LoopName) =>
  Option.match(resolveLoopName(instance.loops, loop), {
    onNone: () =>
      Effect.logInfo("Loop name refused; no loaded Loop has it, or it is ambiguous", {
        loop,
      }).pipe(
        Effect.andThen(
          Effect.fail(
            LoopNotFoundError.make({
              loop,
              message: "Loop is missing or ambiguous. Use project/loop.",
            }),
          ),
        ),
      ),
    onSome: Effect.succeed,
  });

/**
 * The attention dismissals, which both the running and the setup Operator answer, with the targets
 * of `targetsOf` the instance.
 */
const makeDismissals = <E extends TargetErrors>(
  targetsOf: (instance: LoadedInstance) => WriteTargets<E>,
) =>
  Effect.gen(function* () {
    const acknowledgements = yield* AttentionAcknowledgements;
    const instances = yield* CurrentInstance;

    const dismissNeed = Effect.fn("Operator.dismissNeed")(function* (key: AttentionKey) {
      const instance = yield* instances.get;
      yield* authorizeWrite(targetsOf(instance), "dismissNeed", key);
      yield* Effect.annotateCurrentSpan({ needId: key.id });

      yield* acknowledgements.dismiss(
        AttentionAcknowledgement.make({
          ...key,
          dismissedBy: yield* requestActor(instance.config.operator),
          dismissedAt: yield* DateTime.now,
        }),
        attentionAudiences(key),
      );
    });
    const undoDismissNeed = Effect.fn("Operator.undoDismissNeed")(function* (key: AttentionKey) {
      const instance = yield* instances.get;
      yield* authorizeWrite(targetsOf(instance), "undoDismissNeed", key);
      yield* Effect.annotateCurrentSpan({ needId: key.id });
      yield* acknowledgements.undo(key, attentionAudiences(key));
    });
    return { dismissNeed, undoDismissNeed } as const;
  });

const makeOperator = Effect.gen(function* () {
  const expressions = yield* ExpressionEngine;
  const streams = yield* StreamCatalog;
  const codeHost = yield* CodeHost;
  const subscriptions = yield* LoopSubscriptions;
  const workerStatus = yield* WorkerStatus;
  const budgets = yield* CycleBudgets;
  const observation = yield* OperatorObservation;
  const runs = yield* RunEngine;
  const controls = yield* LoopControl;
  const items = yield* ItemProjectionReader;
  const repositoryLabels = yield* RepositoryLabelProjectionReader;
  const github = yield* GitHubItemWriter;
  const merger = yield* PullRequestMerger;
  const reader = yield* RunReader;
  const boardMoves = yield* BoardMoves;
  const sources = yield* TriggerSources;
  const backoff = yield* GitHubBackoff;
  const githubChanges = yield* RunGitHubChanges;
  const ci = yield* CiMonitor;
  const runner = yield* EffectRunner;
  const pools = yield* BillingPools;
  const instances = yield* CurrentInstance;
  const scope = yield* Effect.scope;
  const access = yield* Effect.serviceOption(GitHubAccess);
  const plugins = yield* OperatorPlugins;

  const openAskRepository = (askId: CycleBudgetAskId) =>
    Effect.map(budgets.asks, (asks) =>
      Option.map(
        Option.fromUndefinedOr(asks.find(({ id }) => id === askId)),
        (ask) => ask.repository,
      ),
    );
  const askRepository = (askId: CycleBudgetAskId) =>
    Effect.flatMap(
      openAskRepository(askId),
      Option.match({
        onNone: () => budgets.resetRepository(askId),
        onSome: (repository) => Effect.succeedSome(repository),
      }),
    );
  /** The targets that a write member checks its permission on. */
  const executingTargets = (instance: LoadedInstance): WriteTargets<ExecutingTargetErrors> => ({
    run: (runId) =>
      reader.inspect(runId).pipe(
        Effect.tap(({ repository }) => Effect.annotateCurrentSpan({ runId, repository })),
        Effect.map(({ repository }) => repositoryScope(instance, repository)),
      ),
    repository: (repository) => Effect.succeed(repositoryScope(instance, repository)),
    loop: (requested) =>
      Effect.map(resolveLoop(instance, requested), (loop) => ({ loop, scope: loopScope(loop) })),
    // An answered ask keeps its project, so a repeated reset answers its operators the same.
    cycleBudgetAsk: (askId) =>
      Effect.flatMap(
        askRepository(askId),
        Option.match({
          onNone: () =>
            Effect.as(
              Effect.logInfo(
                "Cycle budget ask is neither open nor answered; checking the instance",
                {
                  askId,
                },
              ),
              InstanceScope.make(),
            ),
          onSome: (repository) => Effect.succeed(repositoryScope(instance, repository)),
        }),
      ),
  });
  /** Resolves the target of `operation` with `input` and checks its permission. */
  const authorize = <K extends WriteOperation>(
    instance: LoadedInstance,
    operation: K,
    input: WriteInputs[K],
  ) => authorizeWrite(executingTargets(instance), operation, input);

  /**
   * Returns the loaded definition of Agent `name` for `operation` on Run `runId`. Fails with
   * `RosterAgentNotFoundError` if the roster has no such Agent.
   */
  const rosterAgent = Effect.fn("Operator.rosterAgent")(function* (
    instance: LoadedInstance,
    operation: WriteOperation,
    runId: RunId,
    name: AgentName,
  ) {
    const file = instance.agents.find((agent) => agent.name === name);
    if (file !== undefined) return file.agent;
    yield* Effect.logInfo("Operator request rejected; the Agent is not in the roster", {
      operation,
      runId,
      agent: name,
    });
    return yield* RosterAgentNotFoundError.make({
      agent: name,
      message: `Agent "${name}" is not in the roster`,
    });
  });

  const approve = Effect.fn("Operator.approve")(function* (runId: RunId) {
    const instance = yield* instances.get;
    yield* authorize(instance, "approve", runId);
    yield* Effect.annotateCurrentSpan({ runId });
    const current = yield* runs.inspect(runId);
    if (current.run.state._tag !== "Waiting") {
      yield* Effect.logInfo("Operator approval rejected; the Run is past its gate", {
        runId,
        state: current.run.state._tag,
      });
      return yield* RunOperationRejectedError.make({
        runId,
        operation: "approve",
        state: current.run.state._tag,
      });
    }
    const receivedAt = yield* DateTime.now;
    const dedupKeyJson = jsonKey(["operator-approval", runId]);
    const dedupKey = DedupKey.make(dedupKeyJson);

    yield* runs.approve(
      runId,
      Event.make({
        id: EventId.make(dedupKey),
        dedupKey,
        payload: { runId, decision: "approved" },
        receivedAt,
      }),
      ApprovalSource.make({
        channel: "ui",
        approver: yield* requestActor(instance.config.operator),
      }),
    );
    yield* Effect.logInfo("Operator approved Run", { runId });
  });

  const resolveFailure = Effect.fn("Operator.resolveFailure")(function* (
    runId: RunId,
    attemptId: AttemptId,
  ) {
    const instance = yield* instances.get;
    yield* authorize(instance, "resolveFailure", runId);
    yield* Effect.annotateCurrentSpan({ runId, attemptId });
    const actor = yield* requestActor(instance.config.operator);
    yield* runs.resolveFailure(runId, attemptId, actor);
  });

  const retryEffect = Effect.fn("Operator.retryEffect")(function* (
    runId: RunId,
    applicationId: number,
  ) {
    const instance = yield* instances.get;
    yield* authorize(instance, "retryEffect", runId);
    yield* Effect.annotateCurrentSpan({ runId, applicationId });
    yield* runner.retry(runId, applicationId);
  });

  const rerunWorkflow = Effect.fn("Operator.rerunWorkflow")(function* (request: WorkflowRerun) {
    yield* Effect.annotateCurrentSpan({ ...request });
    const instance = yield* instances.get;
    const { scope } = yield* authorize(instance, "rerunWorkflow", request);
    if (scope._tag !== "Project") {
      yield* Effect.logInfo("Workflow rerun refused outside a project", { ...request });
      return yield* BoardProjectNotFound.make({ repository: request.repository });
    }
    yield* ci.rerunWorkflow(request);
  });

  const applyCiLabels = Effect.fn("Operator.applyCiLabels")(function* (
    runId: RunId,
    attemptId: AttemptId,
  ) {
    const instance = yield* instances.get;
    yield* authorize(instance, "applyCiLabels", runId);
    yield* Effect.annotateCurrentSpan({ runId, attemptId });
    const actor = yield* requestActor(instance.config.operator);
    yield* ci.applyLabelsAfterGreen(runId, attemptId, actor);
  });

  const pickOutcome = Effect.fn("Operator.pickOutcome")(function* (
    runId: RunId,
    attemptId: AttemptId,
    outcome: OutcomeName,
  ) {
    const instance = yield* instances.get;
    yield* authorize(instance, "pickOutcome", runId);
    yield* Effect.annotateCurrentSpan({ runId, attemptId, outcome });
    const actor = yield* requestActor(instance.config.operator);
    yield* runs.pickOutcome(runId, attemptId, outcome, actor);
    yield* Effect.logInfo("Operator picked the Run's outcome", { runId, attemptId, outcome });
  });

  const retry = Effect.fn("Operator.retry")(function* (runId: RunId) {
    const instance = yield* instances.get;
    yield* authorize(instance, "retry", runId);
    yield* Effect.annotateCurrentSpan({ runId });

    yield* runs.retry(
      runId,
      RetryRequest.make({
        requestedBy: yield* requestActor(instance.config.operator),
        amendment: Option.none(),
      }),
    );
    yield* Effect.logInfo("Operator retried Run", { runId });
  });

  const editAndRetry = Effect.fn("Operator.editAndRetry")(function* (
    runId: RunId,
    edit: EditAndRetry,
  ) {
    const instance = yield* instances.get;
    yield* authorize(instance, "editAndRetry", runId);
    yield* Effect.annotateCurrentSpan({ runId, agent: edit.agent });
    const agent = yield* rosterAgent(instance, "editAndRetry", runId, edit.agent);

    yield* runs.retry(
      runId,
      RetryRequest.make({
        requestedBy: yield* requestActor(instance.config.operator),
        amendment: Option.some(AttemptContext.make({ task: edit.task, agent })),
      }),
    );
    yield* Effect.logInfo("Operator amended and retried Run", { runId, agent: agent.name });
  });

  const retryWithCurrentAgent = Effect.fn("Operator.retryWithCurrentAgent")(function* (
    runId: RunId,
  ) {
    const instance = yield* instances.get;
    yield* authorize(instance, "retryWithCurrentAgent", runId);
    yield* Effect.annotateCurrentSpan({ runId });
    const current = yield* runs.inspect(runId);
    const agent = yield* rosterAgent(instance, "retryWithCurrentAgent", runId, current.agent.name);
    yield* runs.retry(
      runId,
      RetryRequest.make({
        requestedBy: yield* requestActor(instance.config.operator),
        amendment: Option.some(AttemptContext.make({ task: current.task, agent })),
      }),
    );
    yield* Effect.logInfo("Operator retried Run with the current Agent", {
      runId,
      agent: agent.name,
      model: agent.brain.model,
    });
  });

  const runAgain = Effect.fn("Operator.runAgain")(
    function* (runId: RunId, edit: EditAndRetry) {
      const instance = yield* instances.get;
      yield* authorize(instance, "runAgain", runId);
      yield* Effect.annotateCurrentSpan({ runId, agent: edit.agent });
      const current = yield* runs.inspect(runId);
      const loop = instance.loops.find(({ name }) => name === current.run.loop);
      if (loop === undefined) {
        yield* Effect.logInfo("Run again rejected; the Run's Loop is not loaded", {
          runId,
          loop: current.run.loop,
        });
        return yield* LoopNotFoundError.make({
          loop: current.run.loop,
          message: `Run ${runId} cannot run again: loop "${current.run.loop}" is not loaded.`,
        });
      }
      const agent = yield* rosterAgent(instance, "runAgain", runId, edit.agent);
      const descriptor = streams.get(loop.trigger.on);
      const stream = Option.getOrElse(descriptor, () => ({ subject: "item" as const }));
      const since = yield* subscriptions
        .since(loop.name)
        .pipe(Effect.flatMap(Option.match({ onNone: () => DateTime.now, onSome: Effect.succeed })));
      const notesFor: ApprovalNotesFor = Option.match(descriptor, {
        onNone: () => noApprovalNotes,
        onSome: (descriptor) => {
          const subscribed = subscribedLoop(instance, loop, descriptor, since);
          return (policy) => sources.approval(subscribed, policy, current.event.payload);
        },
      });

      const result = yield* runs.runAgain(
        runId,
        RunAgainRequest.make({
          step: loop.step,
          ...(yield* approvalFor(
            expressions,
            notesFor,
            loop,
            { name: current.repository },
            current.event.payload,
          )),
          cycleLimit: cycleLimitOf(loop, stream),
          permissions: loop.permissions,
          ciPolicy: loop.ci,
          check: loop.check,
          context: AttemptContext.make({ task: edit.task, agent }),
          requestedBy: yield* requestActor(instance.config.operator),
        }),
      );
      yield* Effect.logInfo(
        "Operator ran a Run again",
        Match.valueTags(result, {
          Claimed: ({ runId: openedRunId }) => ({ runId, agent: agent.name, openedRunId }),
          CycleBlocked: ({ ask }) => ({ runId, agent: agent.name, askId: ask.id }),
        }),
      );
      return result;
    },
    Effect.provideService(StreamCatalog, streams),
    Effect.provideService(CodeHost, codeHost),
  );

  const intervene = Effect.fn("Operator.intervene")(function* (
    runId: RunId,
    input: SessionIntervention,
  ) {
    const instance = yield* instances.get;
    yield* authorize(instance, "intervene", runId);
    yield* Effect.annotateCurrentSpan({
      runId,
      attemptId: input.attemptId,
      action: input.action._tag,
    });
    const actor = yield* requestActor(instance.config.operator);
    yield* runs.intervene(
      runId,
      input.attemptId,
      Intervention.make({
        operator: Option.getOrElse(actor, () => "local operator"),
        target: input.target,
        action: input.action,
      }),
    );
  });

  const cancel = Effect.fn("Operator.cancel")(function* (runId: RunId) {
    const instance = yield* instances.get;
    yield* authorize(instance, "cancel", runId);
    yield* Effect.annotateCurrentSpan({ runId });
    yield* runs.cancel(runId);
    yield* Effect.logInfo("Operator canceled Run", { runId });
  });

  const pause = Effect.fn("Operator.pause")(function* (requested: LoopName) {
    const instance = yield* instances.get;
    const { input: loop } = yield* authorize(instance, "pause", requested);
    yield* Effect.annotateCurrentSpan({ loop });
    return yield* controls.pause(loop);
  });
  const unpause = Effect.fn("Operator.unpause")(function* (requested: LoopName) {
    const instance = yield* instances.get;
    const { input: loop } = yield* authorize(instance, "unpause", requested);
    yield* Effect.annotateCurrentSpan({ loop });
    const state = yield* controls.unpause(loop);
    // A paused Loop holds its queued CI fixes; admit them now instead of at the next reconcile.
    // The request doesn't wait for their GitHub rechecks.
    yield* runs.admitCiFixes.pipe(
      Effect.tapError((error) =>
        Effect.logWarning(
          "Could not admit the queued CI fixes after unpausing the Loop; the periodic reconcile retries them",
          { loop, errorTag: error._tag },
        ),
      ),
      Effect.ignore,
      Effect.forkIn(scope),
    );
    return state;
  });

  const moveBoardItem = Effect.fn("Operator.moveBoardItem")(
    function* (move: BoardMove) {
      const instance = yield* instances.get;
      yield* authorize(instance, "moveBoardItem", move);
      yield* Effect.annotateCurrentSpan({
        repository: move.repository,
        item: move.item,
        lane: move.toLane,
      });
      const repository = boardRepositories(instance.config).find(
        ({ name }) => canonicalRepositoryName(name) === canonicalRepositoryName(move.repository),
      );
      if (repository === undefined) {
        return yield* BoardProjectNotFound.make({ repository: move.repository });
      }
      const [storedItems, labelProjection] = yield* Effect.all(
        [
          reader
            .list({ closedLimit: 0 })
            .pipe(Effect.flatMap((runs) => readBoardItems(items, repository.name, runs))),
          repositoryLabels.get(move.repository),
        ] as const,
        { concurrency: "unbounded" },
      );
      // Place each card as the Board does, so the move records the lane that the card left.
      const summaries = yield* reader.forItems(storedItems.map(({ itemKey }) => itemKey));
      const runEvents = yield* readRunningEvents(reader, summaries);
      const runWorkers = declaredWorkers(instance.config.workers);
      const board = yield* projectBoard(
        repository,
        Option.match(labelProjection, {
          onNone: () => [],
          onSome: ({ labels }) => labels.map(({ name }) => name),
        }),
        storedItems,
        // Placement reads no pause state, so these views leave every Loop unpaused.
        summaries.map((summary) => runSummaryView(summary, new Set(), runWorkers)),
        pools,
        [],
        new Map(),
        new Map(),
        runEvents,
      );
      const source = board.lanes.find(({ items: laneItems }) =>
        laneItems.some(({ items }) => items.some(({ number }) => number === move.item)),
      );
      const movedItem = storedItems.find(({ ordinal }) => ordinal === move.item);
      if (source === undefined || movedItem === undefined) {
        return yield* BoardItemNotFound.make({ repository: move.repository, item: move.item });
      }
      const target = board.lanes.find(({ id }) => id === move.toLane);
      if (target === undefined) {
        return yield* BoardLaneNotFound.make({ repository: move.repository, lane: move.toLane });
      }
      if (target._tag === "ReadOnlyBoardLane") {
        return yield* BoardLaneReadOnly.make({ repository: move.repository, lane: move.toLane });
      }
      const mutation = labelMutationForBoardMove(board, target);
      const movedAt = yield* DateTime.now;
      // Recorded before the write, so the Run reader never attributes the swap to an Agent.
      yield* boardMoves.record(
        BoardMoveRecord.make({
          repository: move.repository,
          itemKey: movedItem.itemKey,
          at: movedAt,
          fromLane: source.name,
          toLane: target.name,
          added: mutation.add,
          removed: mutation.remove,
        }),
      );
      const stream =
        movedItem.stream === pullRequestSource ? pullRequestStreamName : issueStreamName;
      const applied = yield* github.updateLabels(move.repository, move.item, mutation).pipe(
        // A failed or interrupted request may have applied part of the label
        // swap. Reconcile it without replacing the writer's original outcome.
        // A rate limit on the write also defers the source's next request to GitHub.
        Effect.onExit((exit) =>
          backoff
            .defer(
              Option.flatMap(Exit.findErrorOption(exit), (error) =>
                error._tag === "GitHubRateLimitError" ? Option.some(error.retryAt) : Option.none(),
              ),
            )
            .pipe(
              Effect.andThen(
                sources.refreshStream(
                  stream,
                  RefreshHint.Item({
                    repository: move.repository,
                    stream,
                    item: movedItem.itemKey,
                  }),
                ),
              ),
              Effect.catchTag("SourceHandlerError", (error) =>
                Effect.logWarning("Could not ask for the moved card's refresh; polling reads it", {
                  repository: move.repository,
                  item: move.item,
                  reason: error.reason,
                  message: error.message,
                }),
              ),
            ),
        ),
      );
      yield* Effect.logInfo("Operator moved a Board card and queued its authoritative refresh", {
        repository: move.repository,
        item: move.item,
        fromLane: source.id,
        toLane: target.id,
        addedLabels: mutation.add.join(", "),
        removedLabels: mutation.remove.join(", "),
        labels: applied.join(", "),
      });
    },
    Effect.tapError((error) =>
      Effect.logWarning("Board move rejected", {
        errorTag: error._tag,
        message: error.message,
      }),
    ),
  );

  const resetCycleBudget = Effect.fn("Operator.resetCycleBudget")(function* (
    askId: CycleBudgetAskId,
  ) {
    const instance = yield* instances.get;
    yield* authorize(instance, "resetCycleBudget", askId);
    yield* Effect.annotateCurrentSpan({ askId });
    const key = `cycle-budget-reset:${askId}`;

    const answer = Event.make({
      id: EventId.make(key),
      dedupKey: DedupKey.make(key),
      payload: { action: "reset-cycle-budget", askId },
      receivedAt: yield* DateTime.now,
    });
    const replayed = yield* budgets.reset(askId, answer);
    return CycleBudgetResetView.make({ replayedCiFixEventIds: replayed });
  });

  const mergeCheck = (
    repository: RepositoryName,
    number: GitHubItemNumber,
    head: Option.Option<CommitSha>,
  ) =>
    Effect.flatMap(instances.get, (instance) => merger.check(instance, repository, number, head));

  const mergePullRequest = Effect.fn("Operator.mergePullRequest")(function* (
    request: PullRequestMerge,
  ) {
    const instance = yield* instances.get;
    yield* authorize(instance, "mergePullRequest", request);
    return yield* merger.merge(instance, request);
  });

  const checkGitHubAccess = Effect.gen(function* () {
    const instance = yield* instances.get;
    yield* authorize(instance, "checkGitHubAccess", undefined);
    if (Option.isNone(access)) {
      yield* Effect.logInfo("GitHub access check refused; usine acts on GitHub without an App");
      return yield* BackendUnavailableError.make({
        feature: "github_access_check",
        message: "usine acts on GitHub without a GitHub App, so there is no App access to check.",
      });
    }
    const report = yield* access.value.check;
    return gitHubAccessView(report);
  }).pipe(Effect.withSpan("Operator.checkGitHubAccess"));

  const githubAccess = Effect.gen(function* () {
    const instance = yield* instances.get;
    yield* authorize(instance, "githubAccess", undefined);
    if (Option.isNone(access)) {
      yield* Effect.logDebug("GitHub access read: usine acts on GitHub without an App");
      return GitHubAccessView.make({ checkedAt: null, problems: [] });
    }
    const latest = yield* access.value.latest;
    return Option.match(latest, {
      onNone: () => GitHubAccessView.make({ checkedAt: null, problems: [] }),
      onSome: gitHubAccessView,
    });
  }).pipe(Effect.withSpan("Operator.githubAccess"));

  const resolveWrite = Effect.fn("Operator.resolveWrite")(function* <K extends WriteOperation>(
    request: WriteRequest<K>,
  ) {
    const instance = yield* instances.get;
    yield* Effect.annotateCurrentSpan({ operation: request.operation });
    // An ask that is no longer open can't be requested.
    const targets: WriteTargets<
      Omit<ExecutingTargetErrors, "cycleBudgetAsk"> & {
        readonly cycleBudgetAsk: CycleBudgetResetRejectedError | EnginePersistenceError;
      }
    > = {
      ...executingTargets(instance),
      cycleBudgetAsk: (askId) =>
        Effect.flatMap(
          openAskRepository(askId),
          Option.match({
            onNone: () => Effect.fail(CycleBudgetResetRejectedError.make({ askId })),
            onSome: (repository) => Effect.succeed(repositoryScope(instance, repository)),
          }),
        ),
    };
    return yield* resolveWriteRequest(readableTargets(targets), request);
  });

  const authorizeRequest = Effect.fn("Operator.authorizeWrite")(function* <
    K extends WriteOperation,
  >(request: WriteRequest<K>) {
    const instance = yield* instances.get;
    yield* Effect.annotateCurrentSpan({ operation: request.operation });
    yield* authorizeWrite(executingTargets(instance), request.operation, request.input);
  });

  return {
    ...observation,
    approve,
    cancel,
    resolveWrite,
    authorizeWrite: authorizeRequest,
    runWorkerPreflight: (worker: WorkerName) =>
      Effect.flatMap(instances.get, (instance) =>
        authorize(instance, "runWorkerPreflight", worker),
      ).pipe(Effect.andThen(workerStatus.runPreflight(worker)), Effect.map(workerPreflightView)),
    discardLeftovers: (worker: WorkerName) =>
      Effect.flatMap(instances.get, (instance) =>
        authorize(instance, "discardLeftovers", worker),
      ).pipe(Effect.andThen(runs.discardLeftovers(worker)), Effect.asVoid),
    runPluginPreflight: (plugin: PluginName) =>
      Effect.flatMap(instances.get, (instance) =>
        authorize(instance, "runPluginPreflight", plugin),
      ).pipe(Effect.andThen(plugins.preflight(plugin))),
    checkGitHubAccess,
    githubAccess,
    moveBoardItem,
    mergeCheck,
    mergePullRequest,
    githubChanges: (runId: RunId) =>
      Effect.flatMap(instances.get, (instance) =>
        reader.inspect(runId).pipe(
          Effect.flatMap((snapshot) =>
            requirePermission("read", repositoryScope(instance, snapshot.repository)),
          ),
          Effect.andThen(githubChanges.read(instance.config.workers, runId)),
        ),
      ),
    pause,
    retry,
    resolveFailure,
    applyCiLabels,
    rerunWorkflow,
    retryEffect,
    pickOutcome,
    editAndRetry,
    retryWithCurrentAgent,
    runAgain,
    intervene,
    unpause,
    resetCycleBudget,
    ...(yield* makeDismissals(executingTargets)),
  } as const;
});

/**
 * The Operator of setup mode, before the instance can act on GitHub as its App or a personal
 * identity. Its overview carries `errorTag`, and the members that need GitHub fail with
 * `BackendUnavailableError`.
 */
const makeSetupOperator = (errorTag: string) =>
  Effect.gen(function* () {
    const observation = yield* OperatorObservation;
    const unavailable = BackendUnavailableError.make({
      message: "GitHub isn't connected. Finish setup to use operator actions.",
    });
    /** Opens the `Operator.<operation>` span, annotates it with `annotations`, and fails. */
    const refuse = <Args extends ReadonlyArray<unknown>>(
      operation: string,
      annotations: (...args: Args) => Readonly<Record<string, string | number>>,
    ) =>
      Effect.fn(`Operator.${operation}`)(function* (...args: Args) {
        const ids = annotations(...args);
        yield* Effect.annotateCurrentSpan(ids);
        yield* Effect.logInfo("Operator call refused; GitHub isn't connected", {
          operation,
          errorTag,
          ...ids,
        });
        return yield* unavailable;
      });
    /** Logs that the target of a call can't be found without the GitHub App, and fails. */
    const unavailableTarget = (target: string) =>
      Effect.logInfo("Operator call refused; GitHub isn't connected", {
        operation: "resolveWrite",
        target,
        errorTag,
      }).pipe(Effect.andThen(Effect.fail(unavailable)));
    const targets: WriteTargets<SameTargetErrors<BackendUnavailableError>> = {
      run: () => unavailableTarget("run"),
      repository: () => unavailableTarget("repository"),
      loop: () => unavailableTarget("loop"),
      cycleBudgetAsk: () => unavailableTarget("cycle budget ask"),
    };
    const run = (runId: RunId) => ({ runId });
    const attempt = (runId: RunId, attemptId: AttemptId) => ({ runId, attemptId });
    const edited = (runId: RunId, edit: EditAndRetry) => ({ runId, agent: edit.agent });
    const worker = (worker: WorkerName) => ({ worker });
    const loop = (loop: LoopName) => ({ loop });

    return {
      ...observation,
      ...(yield* makeDismissals(() => targets)),
      overview: Effect.map(
        observation.overview,
        ({ projects, loops, needsYou, dismissedNeeds, webPages }): FactoryOverview =>
          NeedsSetupOverview.make({
            errorTag,
            projects,
            loops,
            needsYou,
            dismissedNeeds,
            webPages,
          }),
      ),
      githubChanges: refuse("githubChanges", run),
      approve: refuse("approve", run),
      resetCycleBudget: refuse("resetCycleBudget", (askId: CycleBudgetAskId) => ({ askId })),
      retry: refuse("retry", run),
      resolveFailure: refuse("resolveFailure", attempt),
      retryEffect: refuse("retryEffect", (runId: RunId, applicationId: number) => ({
        runId,
        applicationId,
      })),
      rerunWorkflow: refuse("rerunWorkflow", ({ repository, workflowRunId }: WorkflowRerun) => ({
        repository,
        workflowRunId,
      })),
      applyCiLabels: refuse("applyCiLabels", attempt),
      pickOutcome: refuse(
        "pickOutcome",
        (runId: RunId, attemptId: AttemptId, outcome: OutcomeName) => ({
          runId,
          attemptId,
          outcome,
        }),
      ),
      editAndRetry: refuse("editAndRetry", edited),
      retryWithCurrentAgent: refuse("retryWithCurrentAgent", run),
      runAgain: refuse("runAgain", edited),
      intervene: refuse("intervene", (runId: RunId, input: SessionIntervention) => ({
        runId,
        attemptId: input.attemptId,
        action: input.action._tag,
      })),
      cancel: refuse("cancel", run),
      resolveWrite: Effect.fn("Operator.resolveWrite")(function* <K extends WriteOperation>(
        request: WriteRequest<K>,
      ) {
        yield* Effect.annotateCurrentSpan({ operation: request.operation });
        return yield* resolveWriteRequest(readableTargets(targets), request);
      }),
      authorizeWrite: Effect.fn("Operator.authorizeWrite")(function* <K extends WriteOperation>(
        request: WriteRequest<K>,
      ) {
        yield* Effect.annotateCurrentSpan({ operation: request.operation });
        yield* authorizeWrite(targets, request.operation, request.input);
      }),
      runWorkerPreflight: refuse("runWorkerPreflight", worker),
      discardLeftovers: refuse("discardLeftovers", worker),
      runPluginPreflight: refuse("runPluginPreflight", (plugin: PluginName) => ({ plugin })),
      checkGitHubAccess: refuse("checkGitHubAccess", () => ({}))(),
      githubAccess: refuse("githubAccess", () => ({}))(),
      moveBoardItem: refuse("moveBoardItem", (move: BoardMove) => ({
        repository: move.repository,
        item: move.item,
        lane: move.toLane,
      })),
      pause: refuse("pause", loop),
      unpause: refuse("unpause", loop),
      mergeCheck: refuse(
        "mergeCheck",
        (
          repository: RepositoryName,
          pullRequest: GitHubItemNumber,
          _head: Option.Option<CommitSha>,
        ) => ({
          repository,
          pullRequest,
        }),
      ),
      mergePullRequest: refuse("mergePullRequest", (merge: PullRequestMerge) => ({
        repository: merge.repository,
        pullRequest: merge.pullRequest,
      })),
    } as const;
  });

/**
 * The operator's factory view and actions for approving, retrying, canceling, and directing work.
 */
export class Operator extends Context.Service<
  Operator,
  Omit<OperatorObservation["Service"], "overview"> & {
    /**
     * Builds the instance's Projects, Boards, Runs, and items needing operator attention, as
     * `OperatorObservation.overview` does. In setup mode, returns the needs-setup overview.
     */
    readonly overview: Effect.Effect<FactoryOverview, OperatorObservationError>;
    /** Acknowledges only the displayed revision, preserving the run or ask state. */
    readonly dismissNeed: (key: AttentionKey) => Effect.Effect<void, OperatorError>;
    /** Removes the acknowledgement of this revision. */
    readonly undoDismissNeed: (key: AttentionKey) => Effect.Effect<void, OperatorError>;
    /**
     * Answers the current cycle-budget ask, requests fresh polling, and returns the blocked CI fix
     * events the reset replayed.
     */
    readonly resetCycleBudget: (
      askId: CycleBudgetAskId,
    ) => Effect.Effect<CycleBudgetResetView, OperatorError>;
    /**
     * Records the operator's approval of a waiting Run, attributed to the operator login in
     * `usine.yaml` if one is set. Execution still waits for Worker capacity.
     */
    readonly approve: (runId: RunId) => Effect.Effect<void, OperatorError>;
    /** Resolves attention for the displayed failed Attempt. Rejects stale requests. */
    readonly resolveFailure: (
      runId: RunId,
      attemptId: AttemptId,
    ) => Effect.Effect<void, OperatorError>;
    /**
     * Applies the label changes that a Run recorded when its CI wait started, after the wait ended
     * because CI on its head didn't finish, once CI on that head has passed, and resolves the
     * displayed failed Attempt. Fails with `CiNotPassedError` while CI on the head hasn't passed in
     * full or after its pull request closed without a merge.
     */
    readonly retryEffect: (
      runId: RunId,
      applicationId: number,
    ) => Effect.Effect<void, OperatorError>;
    /** Repeats an eligible workflow run of a project repository on its original commit. */
    readonly rerunWorkflow: (request: WorkflowRerun) => Effect.Effect<void, OperatorError>;
    readonly applyCiLabels: (
      runId: RunId,
      attemptId: AttemptId,
    ) => Effect.Effect<void, OperatorError>;
    /**
     * Closes the failed Run whose displayed Attempt reported success without an outcome that
     * usine could apply, with the operator's pick of the Loop's outcomes: applies the outcome's
     * label changes, records it, and resolves the failure. Fails with
     * `RunOperationRejectedError` when the failure or the Loop's outcomes changed, and with
     * `OutcomeLabelsRefusedError` when GitHub refuses the labels.
     */
    readonly pickOutcome: (
      runId: RunId,
      attemptId: AttemptId,
      outcome: OutcomeName,
    ) => Effect.Effect<void, OperatorError>;
    /**
     * Resolves a supervisor turn's call of a write operation without running it: its target in
     * words, the scope that the operation checks its permission on, the permission, and the input
     * as the operation resolves it, such as a short loop name qualified with its project. Fails
     * with `CallTargetNotFoundError` when the target doesn't exist or the caller can't read its
     * scope.
     */
    readonly resolveWrite: <K extends WriteOperation>(
      request: WriteRequest<K>,
    ) => Effect.Effect<WriteResolution<K>, CallTargetNotFoundError>;
    /**
     * Checks the caller's right to make `request`, as the operation's member does before it acts:
     * finds the target that its input names and checks the operation's permission on the
     * target's scope. Runs nothing. Fails with `AccessDenied`, or with what the target's lookup
     * fails with, such as a run that isn't found.
     */
    readonly authorizeWrite: <K extends WriteOperation>(
      request: WriteRequest<K>,
    ) => Effect.Effect<void, OperatorError>;
    /** Requests a new Attempt for a failed Run with its effective task and Agent. */
    readonly retry: (runId: RunId) => Effect.Effect<void, OperatorError>;
    /** Amends a failed Run and requests its next Attempt atomically. */
    readonly editAndRetry: (runId: RunId, edit: EditAndRetry) => Effect.Effect<void, OperatorError>;
    /**
     * Requests a new Attempt for a failed Run with its effective task and the loaded definition of
     * its Agent. Fails with `RosterAgentNotFoundError` if the Agent is no longer loaded.
     */
    readonly retryWithCurrentAgent: (runId: RunId) => Effect.Effect<void, OperatorError>;
    /**
     * Opens a new Run for the Item state of a succeeded or canceled Run, with the edited task and
     * Agent and the Loop file's current settings. Returns the new Run, or the cycle-budget Ask that
     * the Item opened instead.
     */
    readonly runAgain: (
      runId: RunId,
      edit: EditAndRetry,
    ) => Effect.Effect<RunAgainResult, OperatorError>;
    /** Sends an attributed action through a live session's Attempt channel. */
    readonly intervene: (
      runId: RunId,
      input: SessionIntervention,
    ) => Effect.Effect<void, OperatorError>;
    /**
     * Cancels an open Run and interrupts its current Attempt. Does nothing if the Run is already
     * closed.
     */
    readonly cancel: (runId: RunId) => Effect.Effect<void, OperatorError>;
    /** Runs verify-only preflight on one idle worker and returns the stored checks. */
    readonly runWorkerPreflight: (
      worker: WorkerName,
    ) => Effect.Effect<
      WorkerPreflightView,
      WorkerPreflightRejectedError | AccessDenied | BackendUnavailableError
    >;
    /**
     * Answers an `UnconfiguredWorkerNeed` so startup stops reconciling the Attempts recorded on
     * `worker`. Fails with `LeftoversDiscardRejectedError` if `usine.yaml` declares the Worker or
     * it still runs Attempts.
     */
    readonly discardLeftovers: (worker: WorkerName) => Effect.Effect<void, OperatorError>;
    /**
     * Runs the preflight of the plugin `plugin` now, as `PluginSupervisor.preflight` does, and
     * returns its result; null for a plugin without a preflight or before its first one. Fails
     * with `PluginNotFoundError` for a name that no plugin of the instance has.
     */
    readonly runPluginPreflight: (
      plugin: PluginName,
    ) => Effect.Effect<
      PluginPreflightView | null,
      PluginNotFoundError | AccessDenied | BackendUnavailableError
    >;
    /**
     * Checks the GitHub App, its installation, and each registry repository now, and returns the
     * problems found; Needs attention shows them too. Fails with `BackendUnavailableError` when
     * usine acts on GitHub without an App, and keeps the previous problems when GitHub fails.
     */
    readonly checkGitHubAccess: Effect.Effect<
      GitHubAccessView,
      AccessInspectionError | AccessDenied | BackendUnavailableError
    >;
    /**
     * Returns the latest GitHub access check without checking again: when it ended, and the
     * problems found. `checkedAt` is null before the first check ends, and when usine acts on
     * GitHub without an App, which has no App access to check.
     */
    readonly githubAccess: Effect.Effect<GitHubAccessView, AccessDenied | BackendUnavailableError>;
    /**
     * Records the move, swaps lane labels on GitHub, and hints a refresh of the Item's Board
     * position and Loop matches. If the move can't be recorded, nothing is sent to GitHub.
     */
    readonly moveBoardItem: (move: BoardMove) => Effect.Effect<void, BoardMoveError>;
    /**
     * Reads the pull request on GitHub with its Task and returns whether usine would merge it now,
     * with the method, or why it refuses. With `head`, a head that moved is a refusal too.
     */
    readonly mergeCheck: (
      repository: RepositoryName,
      pullRequest: GitHubItemNumber,
      head: Option.Option<CommitSha>,
    ) => Effect.Effect<PullRequestMergeCheckView, MergeCheckError | BackendUnavailableError>;
    /**
     * Merges the pull request at the head that the member read, records the merge for its Task,
     * deletes the head branch when it belongs to the repository, and hints a refresh of the pull
     * request. Fails with `MergeRefusedError` for any refusal of `mergeCheck`, and with
     * `GitHubMergeRefusedError` when GitHub refuses the merge.
     */
    readonly mergePullRequest: (
      merge: PullRequestMerge,
    ) => Effect.Effect<PullRequestMergedView, MergeError | BackendUnavailableError>;
    /**
     * Reads the changes on the Run's GitHub Item during each Attempt from the Item's timeline: the
     * Agent's label, comment, and review changes, and the operator's Board moves.
     */
    readonly githubChanges: (
      runId: RunId,
    ) => Effect.Effect<
      RunGitHubChangesView,
      RunGitHubChangesError | AccessDenied | BackendUnavailableError
    >;
    /**
     * Pauses a Loop: it opens no new Run, and its open Runs start no new Attempt until it is
     * unpaused; an Attempt that already runs finishes. `loop` is project-qualified, or a short name
     * while it is unique. Fails with `LoopNotFoundError` if no loaded Loop has the name,
     * or if the short name is ambiguous.
     */
    readonly pause: (
      loop: LoopName,
    ) => Effect.Effect<
      LoopRuntimeState,
      LoopNotFoundError | EnginePersistenceError | AccessDenied | BackendUnavailableError
    >;
    /**
     * Lets the Loop's triggers open new Runs again and starts the Runs that the pause held. `loop`
     * is named as for `pause`, and fails the same way.
     */
    readonly unpause: (
      loop: LoopName,
    ) => Effect.Effect<
      LoopRuntimeState,
      LoopNotFoundError | EnginePersistenceError | AccessDenied | BackendUnavailableError
    >;
  }
>()("@usine/orchestrator/operator/operator") {
  /** Provides operator observations and mutations using the run engine and GitHub writers. */
  static readonly layer = Layer.effect(Operator, makeOperator).pipe(
    Layer.provide(
      Layer.mergeAll(
        OperatorObservation.layer,
        OperatorPlugins.layer,
        RunGitHubChanges.layer,
        PullRequestMerger.layer.pipe(Layer.provide(TaskReader.layer)),
      ),
    ),
  );

  /**
   * Provides the Operator while the GitHub App credentials are absent. It answers the reads and
   * the attention dismissals, and its overview is the needs-setup overview with `errorTag`, the
   * tag of the credentials' load failure. The other members fail with `BackendUnavailableError`.
   */
  static readonly setup = (
    errorTag: string,
  ): Layer.Layer<
    Operator,
    never,
    OperatorObservation | AttentionAcknowledgements | CurrentInstance
  > => Layer.effect(Operator, makeSetupOperator(errorTag));
}

export { CiNotPassedError } from "../ci/ci.ts";
export { MergeRefusedError } from "./errors.ts";
export { LoopNotFoundError, PluginNotFoundError, RosterAgentNotFoundError } from "./errors.ts";
export { boardRunSummary } from "./board/projection.ts";
export {
  accessDenied,
  type Caller,
  converseEntry,
  createEntityEntry,
  entryFor,
  instanceEntry,
  operationNotGranted,
  personalCards,
  personalConfiguration,
  personalDesk,
  personalEntity,
  personalMergeCheck,
  personalOverview,
  personalPlugins,
  personalProject,
  personalRevision,
  personalRunBrief,
  personalRunDetail,
  personalRuns,
  personalTask,
  personalTaskSummary,
  personalWorkers,
  type Viewer,
} from "./can.ts";
export {
  BoardProjectNotFoundError,
  BoardItemNotFoundError,
  BoardLaneNotFoundError,
  BoardLaneReadOnlyError,
} from "./errors.ts";
export { StepOutputNotFoundError } from "./errors.ts";
export { jsonBytes, PAGE_BYTES, type Page, pageOf, textPrefix } from "./page.ts";
export type { TaskReadError } from "./errors.ts";
export { OperatorConfiguration } from "./configuration/configuration.ts";
export {
  configurationRevisionView,
  configurationSummary,
  streamView,
} from "./configuration/projection.ts";
export { formKinds, workerKinds } from "./configuration/capabilities.ts";
export { accessProblemEntry } from "./github-access/projection.ts";
export {
  accessProblemNotice,
  accessProblemText,
  gitHubAccountView,
} from "../github-access/explanation.ts";
export { TranscriptAttemptNotFoundError } from "./errors.ts";

export { attentionAudiences, needProjects } from "./attention.ts";
export { completeNeed, NeedFact } from "./needs/fact.ts";

export {
  ConfigurationEditor,
  type ConfigurationEditorError,
  KeptAdministrator,
} from "./configuration/editor.ts";

export { BackendUnavailableError } from "./setup.ts";
import { StreamCatalog } from "@usine/config/stream";
import { issueStreamName, pullRequestStreamName } from "@usine/github/items";
