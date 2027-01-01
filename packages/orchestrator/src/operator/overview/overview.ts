import { backgroundWaitAttentionFor } from "../needs/background.ts";
import { effectFailureNeed, inlineFailures } from "./effects.ts";
import { EffectApplications } from "@usine/engine/effects";
import { jsonKey } from "@usine/core/json-key";
import { upgradeAttentionFor } from "../upgrade/projection.ts";
import { capacityAttentionFor } from "../capacity.ts";
import { checkRunAttentionFor } from "../check-runs.ts";
import { GitHubIdentity } from "@usine/github/identity";
import type { AccessReport } from "@usine/github/diagnosis";
import {
  type AccessCheckFailure,
  GitHubAccess,
  problemsKey,
} from "../../github-access/github-access.ts";
import { currentReport } from "../../github-access/github-access.ts";
import { accessCheckNeeds, accessNeeds } from "../github-access/projection.ts";
import { explainedFailures, sourceFailureNeeds } from "../source-failures.ts";
import { groupProjectViews } from "../projects.ts";
import { isWaitingRun, readApprovalItems } from "../approval.ts";
import { boardRepositories } from "@usine/config/project";
import { AttentionAcknowledgements } from "@usine/engine/attention";
import { partitionNeeds, projectAttention, poolAttentionFor } from "../attention.ts";
import { GitHubLabelName } from "@usine/core/label";
import { BillingPools, type PoolDescriptor } from "@usine/core/agent/pool";
import type { LoadedInstance } from "@usine/config/instance";
import { CycleBudgets } from "@usine/engine/cycle-budget";
import { LoopName } from "@usine/core/loop";
import { RunId } from "@usine/core/run";
import { type ItemKey, type ItemRef } from "@usine/core/item";
import {
  itemReferenceFor,
  namedItem,
  runItemNamesFor,
  runItemReferenceFor,
} from "../item/reference.ts";
import { canonicalRepositoryName } from "@usine/core/repository";
import {
  RunEngine,
  type RunStoreError,
  type UnconfirmedStop,
  UnconfirmedStops,
} from "@usine/engine/engine";
import { ItemProjectionReader } from "@usine/engine/item-projection";
import { LoopControl } from "@usine/engine/loop-control";
import {
  type ProjectionRevision,
  RunReader,
  type RunSummary,
  type RunUsageSource,
  type ItemRunHistory,
} from "@usine/engine/run-reader";
import { RepositoryLabelProjectionReader } from "@usine/engine/repository-label-projection";
import {
  Array as EffectArray,
  Clock,
  Context,
  DateTime,
  Effect,
  Layer,
  Option,
  SynchronizedRef,
} from "effect";
import { readBoardItems } from "../../board/selection.ts";
import { settledItemState } from "../../board/items.ts";
import { projectBoard } from "../../board/projection.ts";
import {
  type IssueOpenings,
  readOpenings,
  taskOpenings,
  taskOpeningViews,
} from "../../board/openings.ts";
import { brainView } from "@usine/api/brain";
import type { LabelPreflightFinding } from "@usine/api/needs";
import { LoopMatches } from "../../loop-matches.ts";
import { labelPreflightFindings } from "../label-findings.ts";
import { type PluginSourceFailure, SourceFailures } from "../../plugins/source/failures.ts";
import { loadedOperations, PluginOperations } from "../../plugins/operations/operations.ts";
import { GitHubTokenRecord, type TokenUnavailability } from "../../github-client/token.ts";
import type { PluginName } from "@usine/core/plugin";
import { CORE_SOURCE, CiReconciler } from "../../ci/reconciler.ts";
import { PluginRegistry } from "../../plugins/registry.ts";
import { TriggerSources } from "../../plugins/supervisor.ts";
import { OutcomePickView } from "@usine/api/needs";
import {
  ApprovalFact,
  attemptAtWork,
  BoardProjectionFact,
  ConfigFileFact,
  CycleBudgetFact,
  EffectExpansionFailureFact,
  GitHubTokenFact,
  type NeedFact,
  runAtWork,
  RunFailureFact,
  UnconfiguredWorkerFact,
  UnconfirmedStopFact,
} from "../needs/fact.ts";
import { pullRequestProgressFor } from "../needs/progress.ts";
import {
  type BoardItemLink,
  BoardTaskView,
  BoardView,
  LabelView,
  ReadOnlyBoardLaneView,
  UncardedRunView,
  WritableBoardLaneView,
} from "@usine/api/board";
import { LoopView, ProjectView, ReadyOverview } from "@usine/api/overview";
import type { RunSummaryView } from "@usine/api/run";
import {
  type EngineWaits,
  readEngineWaits,
  type WorkerWaits,
  readRunningEvents,
  runSummaryView,
  workerWaits,
  declaredWorkers,
  workerAccesses,
} from "../projection.ts";
import { RunUsageReader } from "../usage/usage.ts";
import type { RunUsageView } from "@usine/api/run";
import { taskHistoryUsage } from "../usage/projection.ts";
import { WorkerStatus } from "../../worker-status.ts";
import { workerAttentionFor } from "../worker-attention.ts";

/** What the overview reads from the GitHub access check. */
interface AccessState {
  /** The latest report while it can explain refusals. */
  readonly report: Option.Option<AccessReport>;
  readonly failure: Option.Option<AccessCheckFailure>;
  /** Whether a check ended with a report, or nothing checks access. */
  readonly reported: boolean;
}

/** The number of closed Runs the overview keeps next to the open ones. */
const OVERVIEW_CLOSED_RUNS = 50;

/**
 * Each Board Run's usage at projection time, and the Runs whose Attempt was running then. Token
 * reports don't change the projection revision, so a cached overview rereads these Runs' usage.
 */
interface BoardUsage {
  readonly runs: ReadonlyMap<RunId, RunUsageView>;
  readonly working: ReadonlyArray<RunUsageSource>;
  readonly history: ReadonlyArray<ItemRunHistory>;
  readonly openings: IssueOpenings;
}

interface CachedOverview {
  readonly token: string;
  readonly overview: ReadyOverview;
  readonly usage: BoardUsage;
  readonly running: ReadonlyArray<RunSummaryView>;
}

/**
 * Returns `overview` with the usage of every card that contains a `changed` Run recomputed from
 * `usage`, per pool of `pools`.
 */
const withRunUsage = (
  overview: ReadyOverview,
  changed: ReadonlySet<RunId>,
  usage: ReadonlyMap<RunId, RunUsageView>,
  history: ReadonlyArray<ItemRunHistory>,
  openings: IssueOpenings,
  pools: ReadonlyArray<PoolDescriptor>,
): ReadyOverview => {
  const byItem = new Map(history.map((item) => [item.itemKey, item]));
  return ReadyOverview.make({
    ...overview,
    projects: overview.projects.map((project) =>
      ProjectView.make({
        ...project,
        board: BoardView.make({
          ...project.board,
          lanes: project.board.lanes.map((lane) => {
            const items = lane.items.map((task) => {
              const opened = taskOpenings(
                task.items.map(({ itemKey }) => itemKey),
                openings,
              );
              const items = [
                ...task.items.flatMap(({ itemKey }) => byItem.get(itemKey) ?? []),
                ...opened.map(({ history }) => history),
              ];
              return items.some(({ usageSources }) =>
                usageSources.some(({ run }) => changed.has(run.id)),
              )
                ? BoardTaskView.make({
                    ...task,
                    usage: taskHistoryUsage(pools, items, usage),
                    openings: taskOpeningViews(opened, pools, usage),
                  })
                : task;
            });
            return lane._tag === "WritableBoardLane"
              ? WritableBoardLaneView.make({ ...lane, items })
              : ReadOnlyBoardLaneView.make({ ...lane, items });
          }),
        }),
      }),
    ),
  });
};

/**
 * Returns `project` with the Runs whose Item has no card on its Board, each with the Item that
 * `describe` names and the carded issues that it opened, from `openings`. Also returns what
 * `describe` returned for each of these Runs, including the Items that it can't name.
 */
const withUncardedRuns = Effect.fn("Operator.uncardedRuns")(function* (
  project: ProjectView,
  openings: IssueOpenings,
  describe: (run: RunSummaryView) => Effect.Effect<ItemRef, RunStoreError>,
) {
  yield* Effect.annotateCurrentSpan({ project: project.id ?? project.repository });
  const carded = new Map(
    project.board.lanes.flatMap(({ items }) =>
      items.flatMap((task) => task.items.map((item) => [item.itemKey, item] as const)),
    ),
  );
  const opened = new Map<RunId, Array<BoardItemLink>>();
  for (const [issue, { run }] of openings) {
    const link = carded.get(issue);
    if (link !== undefined) opened.set(run.id, [...(opened.get(run.id) ?? []), link]);
  }
  const described = yield* Effect.forEach(
    project.runs.filter(({ itemKey }) => !carded.has(itemKey)),
    (run) => Effect.map(describe(run), (item) => [run.id, item] as const),
    { concurrency: 4 },
  );
  const uncardedRuns = described.map(([runId, item]) =>
    UncardedRunView.make({
      runId,
      item: namedItem(item),
      issues: (opened.get(runId) ?? []).sort((a, b) => a.number - b.number),
    }),
  );
  yield* Effect.logDebug("Listed the Project's Runs without a card", {
    project: project.id ?? project.repository,
    runs: uncardedRuns.length,
    unnamed: uncardedRuns.filter(({ item }) => item === null).length,
    openedIssues: uncardedRuns.filter(({ issues }) => issues.length > 0).length,
  });
  return { project: ProjectView.make({ ...project, uncardedRuns }), described };
});

const makeOverviewReader = Effect.gen(function* () {
  const acknowledgements = yield* AttentionAcknowledgements;
  const budgets = yield* CycleBudgets;
  const reader = yield* RunReader;
  const applications = yield* EffectApplications;
  const controls = yield* LoopControl;
  const itemReader = yield* ItemProjectionReader;
  const sources = yield* TriggerSources;
  const describeItem = yield* itemReferenceFor;
  const describeItemOfRun = yield* runItemReferenceFor;
  const pullRequestProgress = yield* pullRequestProgressFor;
  const repositoryLabels = yield* RepositoryLabelProjectionReader;
  const tokens = yield* GitHubTokenRecord;
  // Without sources, as in setup mode, no source has failures.
  const sourceFailures = yield* Effect.serviceOption(SourceFailures);
  const readSourceFailures = Option.match(sourceFailures, {
    onNone: () => Effect.succeed<ReadonlyArray<PluginSourceFailure>>([]),
    onSome: ({ current }) => current,
  });
  // Whether every registered source plugin, and the core's CI reconcile when it runs, has reported
  // its failures once, so that pruning the acknowledgements keeps those of the failures they report
  // again. A plugin that isn't attached yet, or is restarting, still counts.
  const registry = yield* Effect.serviceOption(PluginRegistry);
  const ciReconciler = yield* Effect.serviceOption(CiReconciler);
  const reporters: ReadonlyArray<PluginName> = [
    ...Option.match(registry, {
      onNone: () => [],
      onSome: ({ plugins }) =>
        plugins.filter(({ streams }) => streams.length > 0).map(({ name }) => name),
    }),
    ...(Option.isSome(ciReconciler) ? [CORE_SOURCE] : []),
  ];
  const readSourcesReported = Option.match(sourceFailures, {
    onNone: () => Effect.succeed(true),
    onSome: (failures) =>
      Effect.map(failures.reported, (reported) =>
        reporters.every((plugin) => reported.has(plugin)),
      ),
  });
  const loopMatches = yield* LoopMatches;
  const runItemNames = yield* runItemNamesFor;
  // Without plugins' operations, as in setup mode, a repair that names one gets no button.
  const plugins = yield* Effect.serviceOption(PluginOperations);
  const pluginOperations = loadedOperations(plugins);
  const cache = yield* SynchronizedRef.make(Option.none<CachedOverview>());
  const usageReader = yield* RunUsageReader;
  const stops = yield* UnconfirmedStops;
  const engine = yield* Effect.serviceOption(RunEngine);
  const readWaits = readEngineWaits(engine);
  const upgradeAttention = upgradeAttentionFor(
    Effect.map(readWaits, ({ upgrade }) => upgrade),
    acknowledgements,
  );
  const capacityAttention = capacityAttentionFor(
    Effect.map(readWaits, ({ capacity }) => capacity),
    acknowledgements,
  );
  const workerStatus = yield* WorkerStatus;
  const backgroundWaitAttention = yield* backgroundWaitAttentionFor(reader, acknowledgements);
  const workerAttention = workerAttentionFor(reader, acknowledgements, workerStatus);
  const pools = yield* BillingPools;
  const poolAttention = poolAttentionFor(reader, acknowledgements, pools);
  const identity = yield* Effect.serviceOption(GitHubIdentity);
  const checkRunAttention = checkRunAttentionFor(identity, acknowledgements);
  // Without a GitHub App, as with a personal identity or in setup mode, nothing checks access.
  const accessMonitor = yield* Effect.serviceOption(GitHubAccess);
  const readAccess: Effect.Effect<AccessState> = Option.match(accessMonitor, {
    onNone: () => Effect.succeed({ report: Option.none(), failure: Option.none(), reported: true }),
    onSome: ({ latest, failure }) =>
      Effect.gen(function* () {
        const [report, failed, now] = yield* Effect.all([latest, failure, Clock.currentTimeMillis]);
        return {
          report: currentReport(report, now),
          failure: failed,
          reported: Option.isSome(report),
        };
      }),
  });

  const projectOverview = Effect.fn("Operator.projectOverview")(function* (
    instance: LoadedInstance,
    preflightFindings: ReadonlyArray<LabelPreflightFinding>,
    failuresOfSources: ReadonlyArray<PluginSourceFailure>,
    revision: Option.Option<ProjectionRevision>,
    unconfirmedStops: ReadonlyArray<UnconfirmedStop>,
    waits: WorkerWaits,
    engineWaits: EngineWaits,
    access: AccessState,
    tokenUnavailable: Option.Option<TokenUnavailability>,
  ) {
    const [snapshots, states, cycleAsks, workerAttempts] = yield* Effect.all(
      [
        reader.list({ closedLimit: OVERVIEW_CLOSED_RUNS }),
        controls.states,
        budgets.asks,
        reader.attemptsByWorker,
      ] as const,
      { concurrency: "unbounded" },
    );
    const paused = new Set(states.filter((state) => state.paused).map((state) => state.loop));
    const runWorkers = declaredWorkers(instance.config.workers);
    const viewOf = (summary: RunSummary) =>
      runSummaryView(summary, paused, runWorkers, waits, engineWaits);
    const describeRunItem = describeItemOfRun(itemReader, instance);
    const views = snapshots.map(viewOf);
    const runsByRepository = new Map<string, Array<(typeof views)[number]>>();
    for (const view of views) {
      const projectRuns = runsByRepository.get(view.repository) ?? [];
      projectRuns.push(view);
      runsByRepository.set(view.repository, projectRuns);
    }
    const projected = yield* Effect.forEach(
      boardRepositories(instance.config),
      (repository) =>
        Effect.gen(function* () {
          const { name } = repository;
          const projectFindings = preflightFindings.filter(
            ({ repository: findingRepository }) => findingRepository === name,
          );
          const [boardItems, labelProjection] = yield* Effect.all(
            [readBoardItems(itemReader, name, snapshots), repositoryLabels.get(name)] as const,
            { concurrency: "unbounded" },
          );
          const [history, matches, openings] = yield* Effect.all(
            [
              reader.board(
                boardItems.map(({ itemKey }) => itemKey),
                unconfirmedStops.map(({ runId }) => runId),
              ),
              loopMatches.matching(instance, repository, boardItems),
              readOpenings(reader, name, boardItems, viewOf, describeRunItem),
            ] as const,
            { concurrency: "unbounded" },
          );
          const itemLoops = new Map<ItemKey, Array<LoopName>>();
          for (const { loop, item } of matches) {
            itemLoops.set(item.itemKey, [...(itemLoops.get(item.itemKey) ?? []), loop.name]);
          }
          const merged = new Map((runsByRepository.get(name) ?? []).map((run) => [run.id, run]));
          for (const saved of history.runs) {
            const view = viewOf(saved);
            merged.set(view.id, view);
          }
          const projectRuns = [...merged.values()].sort(
            (a, b) => b.openedAt.localeCompare(a.openedAt) || b.id.localeCompare(a.id),
          );
          // The reader keeps ended Attempts' reports, so only running Attempts are read again. A
          // running Run's Event gives its card's lane while its Item has no lane label.
          const usageSources = [
            ...new Map(
              [...history.items, ...Array.from(openings.values(), ({ history }) => history)]
                .flatMap(({ usageSources }) => usageSources)
                .map((source) => [source.run.id, source]),
            ).values(),
          ];
          const [usages, runEvents] = yield* Effect.all(
            [
              Effect.forEach(
                usageSources,
                (summary) =>
                  usageReader
                    .read(summary)
                    .pipe(Effect.map((usage) => [summary.run.id, usage] as const)),
                { concurrency: 4 },
              ),
              readRunningEvents(reader, history.runs),
            ] as const,
            { concurrency: "unbounded" },
          );
          const runUsage = new Map(usages);
          yield* Effect.logDebug("Read the usage of the Board's Runs", {
            repository: name,
            runs: runUsage.size,
          });
          const catalog = Option.match(labelProjection, {
            onNone: () => [],
            onSome: ({ labels }) => labels,
          });
          const board = yield* projectBoard(
            repository,
            catalog.map(({ name }) => name),
            boardItems,
            projectRuns,
            pools,
            cycleAsks.map(({ itemKey }) => itemKey),
            itemLoops,
            runUsage,
            runEvents,
            new Set(unconfirmedStops.map(({ runId }) => runId)),
            new Map(history.items.map((item) => [item.itemKey, item])),
            openings,
          );
          const working = usageSources.filter(({ attempts }) =>
            attempts.some(({ ended }) => !ended),
          );
          const overviewRuns = runsByRepository.get(name) ?? [];
          yield* Effect.logDebug("Bounded overview run history", {
            repository: name,
            historyRuns: projectRuns.length,
            overviewRuns: overviewRuns.length,
            closedLimit: OVERVIEW_CLOSED_RUNS,
          });
          return {
            name,
            projectFindings,
            projectRuns,
            overviewRuns,
            board,
            catalog,
            runUsage,
            working,
            history: history.items,
            openings,
          } as const;
        }),
      { concurrency: 4 },
    );
    const allRuns = new Map(views.map((run) => [run.id, run]));
    for (const { projectRuns } of projected)
      for (const run of projectRuns) allRuns.set(run.id, run);
    // A Run of a repository that usine.yaml no longer lists has no Project to mark.
    const managed = new Set(instance.config.repos.map(({ name }) => canonicalRepositoryName(name)));
    const managedRuns: Array<(typeof views)[number]> = [];
    for (const run of allRuns.values()) {
      if (managed.has(canonicalRepositoryName(run.repository))) managedRuns.push(run);
      else if (run.state._tag === "Waiting" || run.failureUnresolved)
        yield* Effect.logDebug(
          "Run's repository is not in usine.yaml; left out of Needs attention",
          { runId: run.id, repository: run.repository, state: run.state },
        );
    }
    const failedItems = new Set(
      managedRuns.flatMap((run) =>
        run.state._tag !== "Waiting" && run.failureUnresolved ? [run.itemKey] : [],
      ),
    );
    // The Items of failed Runs that are closed, merged, or gone, with their state.
    const settledItemStates = yield* Effect.forEach(
      failedItems,
      (key) =>
        settledItemState(key).pipe(
          Effect.provideService(ItemProjectionReader, itemReader),
          Effect.map(Option.map((state) => [key, state] as const)),
        ),
      { concurrency: 4 },
    );
    const settledItems = new Map(EffectArray.getSomes(settledItemStates));
    const openings: IssueOpenings = new Map(projected.flatMap(({ openings }) => [...openings]));
    const grouped = groupProjectViews(
      instance.config,
      projected.map(({ name, projectFindings, overviewRuns, board, catalog }) =>
        ProjectView.make({
          repository: name,
          status: "clear",
          runs: overviewRuns,
          board,
          labels: catalog.map(({ name: label, color, description }) =>
            LabelView.make({
              name: GitHubLabelName.make(label),
              color: Option.getOrNull(color),
              description: Option.getOrNull(description),
            }),
          ),
          preflightFindings: projectFindings,
        }),
      ),
    );
    const uncarded = yield* Effect.forEach(grouped, (project) =>
      withUncardedRuns(project, openings, describeRunItem),
    );
    const projects = uncarded.map(({ project }) => project);
    const usage: BoardUsage = {
      runs: new Map(projected.flatMap(({ runUsage }) => [...runUsage])),
      working: projected.flatMap(({ working }) => working),
      history: projected.flatMap(({ history }) => history),
      openings,
    };
    const loops = instance.loops.map((loop) =>
      LoopView.make({
        name: loop.name,
        trigger: loop.trigger.on,
        agent: loop.agent,
        paused: paused.has(loop.name),
      }),
    );
    const needsYou: Array<NeedFact> = [
      ...accessNeeds(access.report),
      ...accessCheckNeeds(access.failure),
      ...Option.toArray(
        Option.map(tokenUnavailable, ({ message, since }) =>
          GitHubTokenFact.make({ id: "github-token", message, since: DateTime.formatIso(since) }),
        ),
      ),
    ];
    const loopBrain = (name: LoopName) => {
      const loop = instance.loops.find((loaded) => loaded.name === name);
      const agent = instance.agents.find(({ name: agentName }) => agentName === loop?.agent);
      return agent === undefined ? null : brainView(agent);
    };
    for (const ask of cycleAsks) {
      const item = yield* describeItem(itemReader, ask.itemKey);
      needsYou.push(
        CycleBudgetFact.make({
          id: `cycle-budget:${ask.id}`,
          ask,
          itemLabel: item.label,
          itemUrl: Option.getOrNull(Option.map(item.url, String)),
          ...(yield* pullRequestProgress(itemReader, budgets, ask.itemKey)),
          brain: loopBrain(ask.loop),
        }),
      );
    }
    const cardedItems = new Map(
      projects.flatMap(({ board }) =>
        board.lanes.flatMap(({ items }) =>
          items.flatMap((task) => task.items.map((item) => [item.itemKey, item] as const)),
        ),
      ),
    );
    const waitingRuns = managedRuns.filter(isWaitingRun);
    const approvalItems = yield* readApprovalItems(waitingRuns, cardedItems).pipe(
      Effect.provideService(ItemProjectionReader, itemReader),
    );
    yield* runItemNames.retain([
      ...waitingRuns,
      ...managedRuns.filter(({ failureUnresolved }) => failureUnresolved),
    ]);
    const approvalSources = yield* runItemNames.read(waitingRuns, approvalItems, describeRunItem);
    // The items that the boards already read for their runs without a card.
    const uncardedItems = new Map(uncarded.flatMap(({ described }) => described));
    const fixRuns = yield* reader.ciFixRuns(
      managedRuns.filter(({ failureUnresolved }) => failureUnresolved).map(({ id }) => id),
    );
    for (const { momentId, ...failure } of yield* applications.expansionFailures) {
      if (!managed.has(canonicalRepositoryName(failure.repository))) continue;
      needsYou.push(
        EffectExpansionFailureFact.make({ id: `effect-moment:${momentId}`, ...failure }),
      );
    }
    for (const row of yield* applications.failures) {
      if (!managed.has(canonicalRepositoryName(row.repository))) continue;
      needsYou.push(effectFailureNeed(row));
    }
    const failedAttemptIds = managedRuns.flatMap(({ failureUnresolved, attempts }) => {
      const last = attempts.at(-1);
      return failureUnresolved && last !== undefined ? [last.id] : [];
    });
    const inline = yield* applications.failed(failedAttemptIds);
    const refusals = EffectArray.groupBy(inline, ({ attemptId }) => attemptId);
    for (const run of managedRuns) {
      if (isWaitingRun(run)) {
        needsYou.push(
          ApprovalFact.make({
            id: `approval:${run.id}`,
            repository: run.repository,
            runId: run.id,
            approvalDecision: run.approvalDecision,
            ...runAtWork(run),
            loop: run.loop,
            item: approvalItems.get(run.itemKey) ?? null,
            source: approvalSources.get(run.id) ?? null,
          }),
        );
      } else if (run.failureUnresolved) {
        const attempt = run.attempts.at(-1);
        if (attempt?.outcome?._tag !== "Failed") {
          return yield* Effect.die(new Error(`Failed run ${run.id} has no failed attempt`));
        }
        const settled = settledItems.get(run.itemKey);
        if (settled !== undefined) {
          yield* Effect.logDebug(
            "Failed Run's Item is closed; left out of Needs attention and the Project status",
            {
              runId: run.id,
              itemKey: run.itemKey,
              itemState: settled,
              failure: attempt.outcome.failure._tag,
            },
          );
          continue;
        }
        const item = uncardedItems.get(run.id);
        const failed = {
          id: `run-failure:${run.id}:${attempt.id}`,
          repository: run.repository,
          runId: run.id,
          loop: run.loop,
          source: item === undefined ? null : yield* runItemNames.name(run.id, item),
          failure: attempt.outcome.failure,
          outOfMemory: attempt.outOfMemory,
          ...attemptAtWork(attempt),
          ...inlineFailures(refusals[attempt.id] ?? []),
          fixRun: fixRuns.get(run.id) ?? null,
        };
        // The keys stay absent for other failures, so their attention revisions don't change.
        const withAttempt = run.can.applyCiLabels.allowed
          ? { ...failed, unfinishedCiAttemptId: attempt.id }
          : failed;
        const withCi =
          run.incompleteWorkflowRunIds === undefined
            ? withAttempt
            : { ...withAttempt, incompleteWorkflowRunIds: run.incompleteWorkflowRunIds };
        needsYou.push(
          RunFailureFact.make(
            run.pickableOutcomes === undefined
              ? withCi
              : {
                  ...withCi,
                  outcomePick: OutcomePickView.make({
                    attemptId: attempt.id,
                    outcomes: run.pickableOutcomes,
                  }),
                },
          ),
        );
      }
    }
    for (const project of projects) {
      for (const failure of project.board.failures) {
        needsYou.push(
          BoardProjectionFact.make({
            id: `board-projection:${failure.repository}:${failure.itemKey}`,
            failure,
          }),
        );
      }
    }
    // Every failure stays in the projection, so it marks its project; a member's view leaves out
    // those that another entry in that view explains.
    needsYou.push(...sourceFailureNeeds(failuresOfSources));
    const explained = explainedFailures(needsYou);
    if (explained > 0) {
      yield* Effect.logDebug(
        "Other entries explain source failures; members who see those entries don't see them",
        { explained },
      );
    }
    for (const { file, error } of instance.invalidAgents) {
      needsYou.push(ConfigFileFact.make({ id: `config-file:${file}`, kind: "agent", error }));
    }
    for (const { file, error } of instance.quarantinedLoops) {
      needsYou.push(ConfigFileFact.make({ id: `config-file:${file}`, kind: "loop", error }));
    }
    const configuredWorkers = new Set(instance.config.workers.map(({ name }) => name));
    for (const { worker, attempts, running } of workerAttempts) {
      if (configuredWorkers.has(worker)) continue;
      needsYou.push(
        UnconfiguredWorkerFact.make({
          id: `unconfigured-worker:${worker}`,
          worker,
          attempts,
          running,
        }),
      );
    }
    for (const { attemptId, runId, worker } of unconfirmedStops) {
      let run = allRuns.get(runId);
      if (run === undefined) {
        const summary = yield* reader.summary(runId);
        run = viewOf(summary);
      }
      const attempt = run.attempts.find(({ id }) => id === attemptId);
      if (attempt === undefined) {
        yield* Effect.logWarning(
          "The Run has no Attempt with the unconfirmed stop; no need shown",
          {
            runId,
            attemptId,
          },
        );
        continue;
      }
      needsYou.push(
        UnconfirmedStopFact.make({
          id: `unconfirmed-stop:${attemptId}`,
          repository: run.repository,
          runId,
          loop: run.loop,
          attemptNumber: attempt.number,
          worker,
        }),
      );
    }
    const saved = yield* acknowledgements.list;
    const { needsYou: visible, dismissedNeeds } = partitionNeeds(
      needsYou,
      saved,
      projects,
      pluginOperations,
    );
    const overview = ReadyOverview.make({
      projects: projectAttention(projects, visible),
      loops,
      needsYou: visible,
      dismissedNeeds,
      webPages: instance.config.settings.webPages,
    });
    yield* Effect.logDebug("Refreshed operator overview", {
      revision,
      runs: views.length,
      needsYou: visible.length,
      dismissedNeeds: dismissedNeeds.length,
      runsAtWork: usage.working.length,
    });
    return {
      overview,
      usage,
      running: views.filter((run) => run.state._tag === "Running"),
    } as const;
  });

  // Each session keeps its highest report, so a Run's usage changes only with more tokens or
  // another session.
  const refreshWorkingUsage = Effect.fn("Operator.refreshWorkingUsage")(function* (
    cached: CachedOverview,
  ) {
    if (cached.usage.working.length === 0) return cached;
    const read = yield* Effect.forEach(
      cached.usage.working,
      (summary) =>
        usageReader.read(summary).pipe(Effect.map((usage) => [summary.run.id, usage] as const)),
      { concurrency: 4 },
    );
    const changed = new Set(
      read.flatMap(([runId, usage]) => {
        const before = cached.usage.runs.get(runId);
        return before?.tokens === usage.tokens && before.sessions.length === usage.sessions.length
          ? []
          : [runId];
      }),
    );
    if (changed.size === 0) return cached;
    const runs = new Map([...cached.usage.runs, ...read]);
    yield* Effect.logDebug("Refreshed the usage of Runs at work on the cached overview", {
      runsAtWork: read.length,
      changed: changed.size,
    });
    return {
      ...cached,
      overview: withRunUsage(
        cached.overview,
        changed,
        runs,
        cached.usage.history,
        cached.usage.openings,
        pools,
      ),
      usage: { ...cached.usage, runs },
    };
  });

  const overview = Effect.fn("Operator.overview")((instance: LoadedInstance) =>
    SynchronizedRef.modifyEffect(cache, (cached) =>
      Effect.gen(function* () {
        const [
          revision,
          sourcesReported,
          failuresOfSources,
          unconfirmedStops,
          provisioning,
          reconnecting,
          access,
          tokenUnavailable,
          attachRevision,
        ] = yield* Effect.all(
          [
            reader.revision,
            readSourcesReported,
            readSourceFailures,
            stops.list,
            workerStatus.provisioning,
            workerStatus.reconnecting,
            readAccess,
            tokens.current,
            sources.attachRevision,
          ] as const,
          { concurrency: "unbounded" },
        );
        const engineWaits = yield* readWaits;
        const waits = workerWaits(provisioning, reconnecting);
        const reports = {
          sourcesReported,
          accessReported: access.reported,
        };
        const preflightFindings = labelPreflightFindings(failuresOfSources);
        // Without the invalidation singleton, staleness can't be detected, so the cache is
        // bypassed.
        const token = Option.map(revision, (value) =>
          jsonKey([
            value,
            // A plugin names its Runs' Items only while it runs.
            attachRevision,
            instance.config.repos,
            instance.config.projects,
            instance.config.settings.webPages,
            [...workerAccesses(instance.config.workers)],
            instance.loops.map(({ name, agent, trigger, selector }) => [
              name,
              agent,
              trigger,
              selector,
            ]),
            [...instance.invalidAgents, ...instance.quarantinedLoops].map(({ file, error }) => [
              file,
              error.stage,
              error.message,
            ]),
            preflightFindings,
            Option.match(tokenUnavailable, {
              onNone: () => null,
              onSome: ({ message, since }) => [message, DateTime.formatIso(since)],
            }),
            failuresOfSources,
            unconfirmedStops.map(({ attemptId }) => attemptId),
            provisioning,
            reconnecting,
            engineWaits,
            Option.match(access.report, {
              onNone: () => null,
              onSome: ({ problems }) => problemsKey(problems),
            }),
            accessCheckNeeds(access.failure).map(({ since, failures }) => [since, failures]),
          ]),
        );
        if (Option.isNone(token)) {
          yield* Effect.logWarning(
            "Projection revision singleton is missing; the overview cache is bypassed",
          );
          const projected = yield* projectOverview(
            instance,
            preflightFindings,
            failuresOfSources,
            revision,
            unconfirmedStops,
            waits,
            engineWaits,
            access,
            tokenUnavailable,
          );
          return [{ ...projected, reports }, Option.none<CachedOverview>()] as const;
        }
        if (Option.isSome(cached) && cached.value.token === token.value) {
          yield* Effect.logDebug("Reusing unchanged operator overview", {
            revision,
          });
          const current = yield* refreshWorkingUsage(cached.value);
          return [
            { overview: current.overview, running: current.running, reports },
            Option.some(current),
          ] as const;
        }
        const projected = yield* projectOverview(
          instance,
          preflightFindings,
          failuresOfSources,
          revision,
          unconfirmedStops,
          waits,
          engineWaits,
          access,
          tokenUnavailable,
        );
        return [
          { ...projected, reports },
          Option.some({ token: token.value, ...projected }),
        ] as const;
      }),
    ).pipe(
      Effect.flatMap(({ overview, running, reports }) =>
        workerAttention(overview, running, instance.config.workers).pipe(
          Effect.flatMap((view) => backgroundWaitAttention(view, running)),
          Effect.flatMap(poolAttention),
          Effect.flatMap(upgradeAttention),
          Effect.flatMap(capacityAttention),
          Effect.flatMap((view) => checkRunAttention(view, instance.loops)),
          Effect.tap(({ needsYou, dismissedNeeds }) =>
            reports.sourcesReported && reports.accessReported
              ? acknowledgements.prune(
                  [...needsYou, ...dismissedNeeds].map(({ attention }) => attention),
                )
              : Effect.logDebug(
                  "Deferred attention pruning until trigger sources and the GitHub access check report",
                  reports,
                ),
          ),
        ),
      ),
    ),
  );

  return { read: overview } as const;
});

/** A failure to read the stored records that the overview projects. */
type OverviewReadError = RunStoreError;

/** Builds the instance's Projects, Boards, and Needs attention, and caches the result. */
export class OverviewReader extends Context.Service<
  OverviewReader,
  {
    /**
     * Returns the instance's overview with Worker, pool, upgrade, capacity, and webhook attention
     * applied and no access filter. The result is cached until the projection revision or
     * instance changes, except for running Attempts' token usage.
     */
    readonly read: (instance: LoadedInstance) => Effect.Effect<ReadyOverview, OverviewReadError>;
  }
>()("@usine/orchestrator/operator/overview/overview/OverviewReader") {
  static readonly layer = Layer.effect(OverviewReader, makeOverviewReader);
}
