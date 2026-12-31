import { RequestPermissions, permits, InstanceScope } from "@usine/core/access";
import { visibleRepository } from "../access.ts";
import type { LoadedInstance } from "@usine/config/instance";
import { StreamCatalog } from "@usine/config/stream";
import { type Agent, sameAgent } from "@usine/core/agent";
import { CycleBudgetAsk } from "@usine/core/cycle-budget";
import { BillingPools } from "@usine/core/agent/pool";
import type { AgentSessionId, ToolStarted } from "@usine/core/agent/session";
import type { ItemKey } from "@usine/core/item";
import { RepositoryName, canonicalRepositoryName } from "@usine/core/repository";
import * as RunState from "@usine/core/run/state";
import { CycleBudgets } from "@usine/engine/cycle-budget";
import { ItemProjectionReader } from "@usine/engine/item-projection";
import { LoopControl } from "@usine/engine/loop-control";
import {
  failedOnConfiguration,
  holdsForConfiguration,
  type RunStoreError,
  RunEngine,
  UnconfirmedStops,
} from "@usine/engine/engine";
import { type LoopSighting, RunReader, type RunSummary } from "@usine/engine/run-reader";
import {
  type TranscriptEntry,
  TranscriptPageQuery,
  TranscriptWorkerQuery,
} from "@usine/engine/transcript";
import {
  Array as Arr,
  Context,
  DateTime,
  Effect,
  Layer,
  Match,
  Option,
  Order,
  Predicate,
  Record,
  Result,
  Schema,
} from "effect";
import { projectedItem } from "../../board/items.ts";
import { LoopMatches } from "../../loop-matches.ts";
import { gitHubPluginName } from "@usine/github/items";
import { SourceStatus } from "../../plugins/source/status.ts";
import {
  type PreflightCheck,
  type WorkerPreflight,
  type QueuedRun,
  WorkerStatus,
} from "../../worker-status.ts";
import { MachineView } from "@usine/api/workers";
import { machineView, provisioningPauseView } from "../machines/projection.ts";
import { AttemptSummaryView } from "@usine/api/run";
import { BoardItemLink } from "@usine/api/board";
import { WorkerSlotsView } from "@usine/api/configuration";
import { checkView } from "../configuration/projection.ts";
import { readRunSources, runItemReferenceFor } from "../item/reference.ts";
import { declaredWorkers, readEngineWaits, runSummaryView, workerWaits } from "../projection.ts";
import { RunSummaryView, UnconfirmedStopView } from "@usine/api/run";
import { allowed } from "@usine/core/can";
import { stallAction } from "../core-operations/actions.ts";
import { runUsageSource, usageSummary } from "../usage/projection.ts";
import { RunUsageReader } from "../usage/usage.ts";

import {
  AwaitingApprovalView,
  AwaitingPollView,
  BehindRunView,
  ClosedRunView,
  ClosedUnchangedView,
  ConfigurationHeldView,
  CycleBudgetUsedUpView,
  DeskView,
  LoopPausedView,
  ProviderRetryingView,
  QueuedForWorkerView,
  RepositoryPollView,
  RunFailedView,
  RunningAttemptView,
  StallReasonView,
  StalledItemView,
  ToolCallView,
  SuppressedForOperatorView,
  WaitingForStopView,
  WaitingForUpgradeView,
  WorkerSilentView,
  WorkerView,
} from "@usine/api/desk";

/** The number of newest transcript rows the desk reads per running Attempt. */
const RECENT_TRANSCRIPT_ROWS = 200;
/** The number of closed Runs in Last outcomes. */
const LAST_OUTCOMES = 10;
/**
 * The number of recently closed Runs the desk reads before excluding those replaced before
 * starting.
 */
const CLOSED_RUNS_READ = 100;
/**
 * The number of newest Items per repository that the desk matches against the Loops, the same as a
 * Board shows.
 */
const DESK_ITEMS = 500;
/** The desk's facts about one Loop on one matched Item. */
interface StallFacts {
  /** The Loop's Runs on the Item, newest first. */
  readonly runs: ReadonlyArray<RunSummaryView>;
  readonly sighting: Option.Option<LoopSighting>;
  readonly paused: boolean;
  /** The Item's open cycle-budget Ask. */
  readonly ask: Option.Option<CycleBudgetAsk>;
  /** The scheduler's captured priority, lane, and queue position for each run. */
  readonly queue: ReadonlyMap<RunSummaryView["id"], QueuedRun>;
  /** The machine being created for each Run's next Attempt. */
  readonly creating: ReadonlyMap<RunSummaryView["id"], MachineView>;
  /** The Attempt on the Item whose parent task isn't confirmed stopped, for the Loop's open Run. */
  readonly stop: Option.Option<UnconfirmedStopView>;
  /** The Loop's newest Run on the Item if it failed on its configuration. */
  readonly configurationFailure: Option.Option<ConfigurationFailedRun>;
}

/** The Loop's newest Run on an Item, whose last Attempt failed on its configuration. */
interface ConfigurationFailedRun {
  readonly run: RunSummaryView;
  /**
   * Whether the engine's configuration hold keeps the Item from opening a Run of the Loop's loaded
   * Agent.
   */
  readonly held: boolean;
  /** Whether the loaded definition of the Run's Agent differs from the Run's. */
  readonly agentChanged: boolean;
}

/**
 * Returns why a Loop's matched Item isn't moving, checking the engine's rules in order, or `None`
 * while an Attempt runs on the Item.
 */
const stallReason = ({
  runs,
  sighting,
  paused,
  ask,
  queue,
  creating,
  stop,
  configurationFailure,
}: StallFacts): Option.Option<StallReasonView> => {
  const open = runs.find(({ state }) => RunState.isOpenTag(state._tag));
  if (open !== undefined) {
    // The engine doesn't stop an Attempt that already runs, but starts no other one.
    const running = open.attempts.at(-1)?.outcome === null;
    if (Option.isSome(stop) && open.state._tag !== "Waiting" && !running)
      return Option.some(WaitingForStopView.make({ run: open, stop: stop.value }));
    if (open.upgradeWait !== null)
      return Option.some(WaitingForUpgradeView.make({ run: open, wait: open.upgradeWait }));
    switch (open.state._tag) {
      case "Running":
        // A paused Loop holds a Run between Attempts, such as one waiting for a retry.
        return paused && !running ? Option.some(LoopPausedView.make()) : Option.none();
      case "AwaitingCi":
        return Option.none();
      case "Waiting":
        return Option.some(AwaitingApprovalView.make({ run: open }));
      default:
        // A paused Loop starts no Attempt, so its Run waits for the unpause, not for a slot.
        if (paused) return Option.some(LoopPausedView.make());
        return Option.some(
          QueuedForWorkerView.make({
            run: open,
            ahead: queue.get(open.id)?.ahead ?? null,
            priority: queue.get(open.id)?.position.priority ?? null,
            creating: creating.get(open.id) ?? null,
          }),
        );
    }
  }
  if (paused) return Option.some(LoopPausedView.make());
  const runOf = (runId: RunSummaryView["id"]) =>
    Option.fromNullishOr(runs.find(({ id }) => id === runId));
  const suppressing = Option.flatMap(
    Option.flatMap(sighting, ({ suppressedBy }) => suppressedBy),
    runOf,
  );
  if (Option.isSome(suppressing)) {
    return Option.some(SuppressedForOperatorView.make({ run: suppressing.value }));
  }
  const held = Option.filter(configurationFailure, ({ held }) => held);
  if (Option.isSome(held)) {
    return Option.some(ConfigurationHeldView.make({ run: held.value.run }));
  }
  if (Option.isSome(ask)) return Option.some(CycleBudgetUsedUpView.make({ ask: ask.value }));
  const owner = Option.flatMap(
    Option.flatMap(sighting, ({ run }) => run),
    runOf,
  );
  if (Option.isSome(owner)) {
    return Option.some(
      owner.value.state._tag === "Failed"
        ? RunFailedView.make({
            run: owner.value,
            agentChangedSinceConfigurationFailure: Option.exists(
              configurationFailure,
              ({ run, agentChanged }) => agentChanged && run.id === owner.value.id,
            ),
          })
        : ClosedUnchangedView.make({ run: owner.value }),
    );
  }
  const behind = Option.flatMap(sighting, (current) => current.behind);
  if (Option.isSome(behind)) return Option.some(BehindRunView.make(behind.value));
  return Option.some(AwaitingPollView.make());
};

/**
 * The Not moving order: reasons that wait on the operator first, those that wait on the factory
 * last.
 */
const REASON_ORDER: ReadonlyArray<StallReasonView["_tag"]> = [
  "AwaitingApproval",
  "SuppressedForOperator",
  "ConfigurationHeld",
  "CycleBudgetUsedUp",
  "RunFailed",
  "ClosedUnchanged",
  "LoopPaused",
  "WaitingForStop",
  "BehindRun",
  "QueuedForWorker",
  "WaitingForUpgrade",
  "AwaitingPoll",
];

const stalledOrder = Order.combineAll([
  Order.mapInput(Order.Number, ({ reason }: StalledItemView) => REASON_ORDER.indexOf(reason._tag)),
  Order.mapInput(Order.String, ({ repository }: StalledItemView) => repository),
  Order.mapInput(Order.flip(Order.Number), ({ item }: StalledItemView) => item.number),
  Order.mapInput(Order.String, ({ loop }: StalledItemView) => loop),
]);

const isActivity = ({ direction, envelope }: TranscriptEntry): boolean => {
  const payload = envelope.payload;
  return (
    direction === "outbound" &&
    payload._tag !== "WorkerUnresponsive" &&
    payload._tag !== "WorkerResponsive" &&
    !(
      payload._tag === "SessionEvent" &&
      (payload.event._tag === "PoolRateLimitsUpdated" || payload.event._tag === "ProviderRetrying")
    )
  );
};

/** The most characters of a string in a running call's arguments; a written file can be large. */
const CALL_TEXT_LENGTH = 200;
const isJsonArray = Schema.is(Schema.Array(Schema.Json));
const isJsonObject = Schema.is(Schema.JsonObject);

/** Returns `input` with every string in it, and in what it holds, cut to `CALL_TEXT_LENGTH`. */
const cutStrings = (input: Schema.Json): Schema.Json => {
  if (Predicate.isString(input)) return input.slice(0, CALL_TEXT_LENGTH);
  if (isJsonArray(input)) return input.map(cutStrings);
  if (isJsonObject(input)) return Record.map(input, cutStrings);
  return input;
};

/**
 * Returns when the Attempt's sessions last worked, the tool call in progress, and which
 * connectivity problems are still open, from its newest transcript rows.
 */
const attemptActivity = (
  entries: ReadonlyArray<TranscriptEntry>,
): Pick<RunningAttemptView, "currentCall" | "lastActivityAt" | "warnings"> => {
  let worker: WorkerSilentView | null = null;
  const providers = new Map<string, ProviderRetryingView>();
  let lastActivity: TranscriptEntry | null = null;
  // The session that worked last, and the calls without a result of each session, oldest first.
  let lastSession: AgentSessionId | null = null;
  const openCalls = new Map<AgentSessionId, Map<string, ToolStarted>>();
  for (const entry of entries) {
    if (isActivity(entry)) lastActivity = entry;
    const payload = entry.envelope.payload;
    if (payload._tag === "WorkerUnresponsive") {
      worker = WorkerSilentView.make({
        worker: payload.worker,
        lastAnsweredAt: DateTime.formatIso(payload.lastAnsweredAt),
      });
    } else if (payload._tag === "WorkerResponsive") {
      worker = null;
    } else if (payload._tag === "SessionEvent") {
      const event = payload.event;
      if (isActivity(entry)) lastSession = event.session.id;
      if (event._tag === "ToolStarted") {
        const calls = openCalls.get(event.session.id) ?? new Map<string, ToolStarted>();
        openCalls.set(event.session.id, calls.set(event.callId, event));
      } else if (event._tag === "ToolFinished") {
        openCalls.get(event.session.id)?.delete(event.callId);
      } else if (event._tag === "SessionIdle" || event._tag === "SessionFinished") {
        openCalls.delete(event.session.id);
      }
      if (event._tag === "ProviderRetrying") {
        providers.set(
          event.session.id,
          ProviderRetryingView.make({
            agent: event.session.agent,
            message: event.message,
            retries: event.retries,
            since: providers.get(event.session.id)?.since ?? DateTime.formatIso(entry.receivedAt),
          }),
        );
      } else if (
        event._tag === "ProviderRecovered" ||
        event._tag === "SessionIdle" ||
        event._tag === "SessionFinished"
      ) {
        providers.delete(event.session.id);
      }
    }
  }
  const call =
    lastSession === null ? undefined : [...(openCalls.get(lastSession)?.values() ?? [])].at(-1);
  return {
    currentCall:
      call === undefined
        ? null
        : ToolCallView.make({ tool: call.tool, input: cutStrings(call.input) }),
    lastActivityAt: lastActivity === null ? null : DateTime.formatIso(lastActivity.receivedAt),
    warnings: [...(worker === null ? [] : [worker]), ...providers.values()],
  };
};

const checkedAt = (check: PreflightCheck): number => DateTime.toEpochMillis(check.checkedAt);

/** Returns the Worker's current preflight check, as described in `WorkerView.preflight`. */
const standingCheck = (preflight: WorkerPreflight): Option.Option<PreflightCheck> => {
  const checks = [
    ...Option.toArray(preflight.prerequisites),
    ...preflight.harnesses.map(({ check }) => check),
  ];
  const failed = checks.filter(({ _tag }) => _tag === "Failed");
  const degraded = checks.filter(({ _tag }) => _tag === "Degraded");
  return Option.fromNullishOr(
    (failed.length > 0 ? failed : degraded.length > 0 ? degraded : checks).reduce<
      PreflightCheck | undefined
    >(
      (newest, check) =>
        newest === undefined || checkedAt(check) > checkedAt(newest) ? check : newest,
      undefined,
    ),
  );
};

/**
 * Returns when a closed Run closed. The fallback (the last Attempt's end or start, else the opening
 * time) only covers the nullable field.
 */
const closedAt = (run: RunSummaryView): string => {
  const last = run.attempts.at(-1);
  return run.closedAt ?? last?.endedAt ?? last?.startedAt ?? run.openedAt;
};

/**
 * Whether the engine canceled the Run before any Attempt because a newer Event or an Item change
 * replaced it.
 */
const replacedBeforeStart = ({ run, attempts }: RunSummary): boolean =>
  attempts.length === 0 &&
  run.state._tag === "Canceled" &&
  run.state.reason._tag !== "OperatorCanceled";

const makeDesk = Effect.gen(function* () {
  const reader = yield* RunReader;
  const controls = yield* LoopControl;
  const budgets = yield* CycleBudgets;
  const itemReader = yield* ItemProjectionReader;
  const describeItemOfRun = yield* runItemReferenceFor;
  const streams = yield* StreamCatalog;
  const status = yield* SourceStatus;
  const loopMatches = yield* LoopMatches;
  const workerStatus = yield* WorkerStatus;
  const stops = yield* UnconfirmedStops;
  const usageReader = yield* RunUsageReader;
  const pools = yield* BillingPools;
  const engine = yield* Effect.serviceOption(RunEngine);
  const readWaits = readEngineWaits(engine);

  const recentActivity = Effect.fn("Operator.desk.recentActivity")(function* (
    attempt: AttemptSummaryView,
  ) {
    yield* Effect.annotateCurrentSpan({ attemptId: attempt.id });
    const [entries, worker] = yield* Effect.all(
      [
        reader.transcript(
          TranscriptPageQuery.make({
            attemptId: attempt.id,
            before: Option.none(),
            limit: RECENT_TRANSCRIPT_ROWS,
          }),
        ),
        reader.transcript(TranscriptWorkerQuery.make({ attemptId: attempt.id })),
      ],
      { concurrency: "unbounded" },
    );
    return attemptActivity([...entries, ...worker]);
  });

  /** Reads the sessions of all Attempts of a Run, or `None` if they can't be read. */
  const runSessions = Effect.fn("Operator.desk.runSessions")(function* (summary: RunSummary) {
    const runId = summary.run.id;
    yield* Effect.annotateCurrentSpan({ runId });
    return yield* usageReader.read(runUsageSource(summary)).pipe(
      Effect.map(({ sessions }) => Option.some(sessions)),
      Effect.catch((error) =>
        Effect.logWarning(
          "Could not read the usage of a running Run; the desk's usage leaves it out",
          { runId, errorTag: error._tag },
        ).pipe(Effect.as(Option.none())),
      ),
    );
  });

  const desk = Effect.fn("Operator.desk")(function* (instance: LoadedInstance) {
    const grants = yield* RequestPermissions;
    const visible = (repository: RepositoryName) => visibleRepository(instance, grants, repository);
    const [
      summaries,
      closed,
      states,
      asks,
      slots,
      queue,
      preflights,
      gitHubStatus,
      unconfirmedStops,
      inFlight,
      pauses,
      reconnecting,
    ] = yield* Effect.all(
      [
        reader.list({ closedLimit: 0 }),
        reader.closed(
          permits(grants, "read", InstanceScope.make())
            ? { limit: CLOSED_RUNS_READ }
            : {
                limit: CLOSED_RUNS_READ,
                repositories: instance.config.repos
                  .filter(({ name }) => visible(name))
                  .map(({ name }) => name),
              },
        ),
        controls.states,
        budgets.asks,
        workerStatus.slots,
        workerStatus.queue,
        workerStatus.preflights,
        status.report(gitHubPluginName),
        stops.list,
        workerStatus.machines,
        workerStatus.provisioning,
        workerStatus.reconnecting,
      ] as const,
      { concurrency: "unbounded" },
    );
    const engineWaits = yield* readWaits;
    const waits = workerWaits(pauses, reconnecting);
    const machineViews = inFlight.map(machineView);
    const creating = new Map(
      machineViews.flatMap((machine) =>
        (machine.state === "creating" || machine.state === "preparing") && machine.runId !== null
          ? [[machine.runId, machine] as const]
          : [],
      ),
    );
    const queued = new Map(queue.map((reservation) => [reservation.runId, reservation]));
    const paused = new Set(states.filter((state) => state.paused).map((state) => state.loop));
    const runWorkers = declaredWorkers(instance.config.workers);
    const repositories = yield* Effect.forEach(
      instance.config.repos,
      (repository) =>
        Effect.gen(function* () {
          const items = yield* itemReader.list(repository.name, {
            source: gitHubPluginName,
            limit: DESK_ITEMS,
          });
          const matches = yield* loopMatches.matching(instance, repository, items);
          return { repository, items, matches };
        }),
      { concurrency: 4 },
    );

    const links = new Map<ItemKey, BoardItemLink>();
    for (const { items, repository } of repositories) {
      for (const stored of items) {
        const projected = yield* Effect.result(projectedItem(repository.name, stored));
        // The Board reports an Item it can't project in Needs you.
        if (Result.isFailure(projected)) continue;
        links.set(projected.success.itemKey, BoardItemLink.make(projected.success));
      }
    }

    const matches = repositories.flatMap(({ repository, matches: repositoryMatches }) =>
      repositoryMatches.map((match) => ({ ...match, repository: repository.name })),
    );
    const matchedKeys = [...new Set(matches.map(({ item }) => item.itemKey))];
    const [history, sightings] = yield* Effect.all(
      [reader.forItems(matchedKeys), reader.sightings(matchedKeys)] as const,
      { concurrency: "unbounded" },
    );
    const runs = new Map(
      [...summaries, ...history].map((summary) => [
        summary.run.id,
        runSummaryView(summary, paused, runWorkers, waits, engineWaits),
      ]),
    );
    const summaryOf = new Map(
      [...summaries, ...history].map((summary) => [summary.run.id, summary]),
    );
    const loadedAgents = new Map(instance.agents.map(({ name, agent }) => [name, agent]));
    /**
     * Returns `newest` with the engine's configuration hold for `loopAgent` and whether its Agent
     * changed, if it failed on its configuration. A summary leaves out the Agent's persona, so this
     * reads the Run's snapshot, and only for such a Run.
     */
    const configurationFailure = Effect.fn("Operator.desk.configurationFailure")(function* (
      newest: RunSummaryView | undefined,
      loopAgent: Agent | undefined,
    ) {
      const summary = newest === undefined ? undefined : summaryOf.get(newest.id);
      if (newest === undefined || summary === undefined || !failedOnConfiguration(summary)) {
        return Option.none<ConfigurationFailedRun>();
      }
      const snapshot = yield* Effect.result(reader.inspect(newest.id));
      if (Result.isFailure(snapshot)) {
        yield* Effect.logWarning(
          "Could not read the Run that failed on its configuration; the desk shows neither its hold nor Retry with current agent",
          { runId: newest.id, errorTag: snapshot.failure._tag },
        );
        return Option.none<ConfigurationFailedRun>();
      }
      const runAgent = loadedAgents.get(snapshot.success.agent.name);
      return Option.some<ConfigurationFailedRun>({
        run: newest,
        held: loopAgent !== undefined && holdsForConfiguration(snapshot.success, loopAgent),
        agentChanged: runAgent !== undefined && !sameAgent(snapshot.success.agent, runAgent),
      });
    });
    const newestFirst = [...runs.values()].sort(
      (left, right) =>
        right.openedAt.localeCompare(left.openedAt) || right.id.localeCompare(left.id),
    );
    /** Returns the unconfirmed stop on `itemKey`, if the desk read its Run. */
    const stopOn = (itemKey: ItemKey): Option.Option<UnconfirmedStopView> =>
      Option.flatMap(
        Option.fromNullishOr(unconfirmedStops.find((stop) => stop.itemKey === itemKey)),
        (stop) =>
          Option.map(
            Option.fromNullishOr(
              runs.get(stop.runId)?.attempts.find(({ id }) => id === stop.attemptId),
            ),
            ({ number }) =>
              UnconfirmedStopView.make({
                runId: stop.runId,
                attemptNumber: number,
                worker: stop.worker,
              }),
          ),
      );

    const notMoving: Array<StalledItemView> = [];
    for (const { loop, item, repository } of matches) {
      const link = links.get(item.itemKey);
      if (link === undefined) continue;
      const loopRuns = newestFirst.filter(
        (run) => run.loop === loop.name && run.itemKey === item.itemKey,
      );
      const loadedAgent = loadedAgents.get(loop.agent);
      const reason = stallReason({
        runs: loopRuns,
        sighting: Option.fromNullishOr(
          sightings.find(
            (sighting) => sighting.loop === loop.name && sighting.itemKey === item.itemKey,
          ),
        ),
        paused: paused.has(loop.name),
        ask: Option.fromNullishOr(asks.find(({ itemKey }) => itemKey === item.itemKey)),
        queue: queued,
        creating,
        stop: stopOn(item.itemKey),
        configurationFailure: yield* configurationFailure(loopRuns[0], loadedAgent),
      });
      if (Option.isNone(reason)) continue;
      yield* Effect.logDebug("Matched Item is not moving", {
        repository,
        loop: loop.name,
        item: item.ordinal,
        reason: reason.value._tag,
        ...Match.valueTags(reason.value, {
          AwaitingApproval: ({ run }) => ({ runId: run.id }),
          SuppressedForOperator: ({ run }) => ({ runId: run.id }),
          ConfigurationHeld: ({ run }) => ({ runId: run.id, agent: run.agent }),
          CycleBudgetUsedUp: ({ ask }) => ({ askId: ask.id }),
          RunFailed: ({ run, agentChangedSinceConfigurationFailure }) => ({
            runId: run.id,
            agentChangedSinceConfigurationFailure,
          }),
          ClosedUnchanged: ({ run }) => ({ runId: run.id, state: run.state }),
          LoopPaused: () => ({}),
          WaitingForStop: ({ run, stop }) => ({
            runId: run.id,
            unstoppedRunId: stop.runId,
            attemptNumber: stop.attemptNumber,
            worker: stop.worker,
          }),
          WaitingForUpgrade: ({ run, wait }) => ({ runId: run.id, target: wait.target }),
          QueuedForWorker: ({ run, ahead }) => ({ runId: run.id, ahead }),
          BehindRun: ({ runId, loop }) => ({ blockingRunId: runId, blockingLoop: loop }),
          AwaitingPoll: () => ({}),
        }),
      });
      notMoving.push(
        StalledItemView.make({
          repository,
          loop: loop.name,
          item: link,
          reason: reason.value,
          // The reader's permission comes in when the desk is personalized.
          action: stallAction(loop.name, reason.value, allowed),
        }),
      );
    }

    const inProgress = newestFirst.flatMap((run) => {
      const attempt = run.attempts.at(-1);
      return run.state._tag === "Running" && attempt !== undefined && attempt.outcome === null
        ? [{ run, attempt }]
        : [];
    });
    const sources = yield* readRunSources(
      inProgress.flatMap(({ run }) => (visible(run.repository) ? [run] : [])),
      links,
      describeItemOfRun(itemReader, instance),
    ).pipe(Effect.provideService(StreamCatalog, streams));
    const allRunning = yield* Effect.forEach(
      inProgress,
      ({ run, attempt }) =>
        Effect.map(recentActivity(attempt), (activity) =>
          RunningAttemptView.make({
            run,
            attempt,
            item: links.get(run.itemKey) ?? null,
            source: sources.get(run.id) ?? null,
            ...activity,
          }),
        ),
      { concurrency: 4 },
    );

    const running = allRunning.filter(({ run }) => visible(run.repository));
    const sessions = yield* Effect.forEach(
      running.flatMap(({ run }) => summaryOf.get(run.id) ?? []),
      runSessions,
      { concurrency: 4 },
    );
    const usage = usageSummary(pools, Arr.getSomes(sessions));

    const lastOutcomes = closed
      .filter((summary) => visible(summary.repository) && !replacedBeforeStart(summary))
      .map((summary) => {
        const run = runSummaryView(summary, paused, runWorkers, waits, engineWaits);
        return ClosedRunView.make({
          run,
          item: links.get(run.itemKey) ?? null,
          closedAt: closedAt(run),
        });
      })
      .sort((left, right) => right.closedAt.localeCompare(left.closedAt))
      .slice(0, LAST_OUTCOMES);

    const slotsByWorker = new Map(slots.map((slot) => [slot.worker, slot]));
    const preflightByWorker = new Map(preflights.map((preflight) => [preflight.worker, preflight]));
    const declared = new Set(instance.config.workers.map(({ name }) => name));
    const workers = [
      ...instance.config.workers.map(({ name }) => name),
      ...slots.map(({ worker }) => worker).filter((worker) => !declared.has(worker)),
    ].map((name) => {
      const slot = slotsByWorker.get(name);
      const preflight = preflightByWorker.get(name);
      return WorkerView.make({
        name,
        paused: instance.config.workers.some((worker) => worker.name === name && worker.paused),
        upgradeWait: engineWaits.upgrade?.wait ?? null,
        slots: WorkerSlotsView.make({
          capacity:
            slot?.capacity ??
            instance.config.workers.find((worker) => worker.name === name)?.maxConcurrentAttempts ??
            0,
          leased: slot?.leased ?? 0,
        }),
        preflight: Option.getOrNull(
          Option.map(Option.flatMap(Option.fromNullishOr(preflight), standingCheck), checkView),
        ),
        machines: machineViews.filter((machine) => machine.worker === name),
        provisioning: Option.getOrNull(
          Option.map(
            Option.fromNullishOr(pauses.find((pause) => pause.worker === name)),
            provisioningPauseView,
          ),
        ),
      });
    });

    // When the GitHub source last finished a full read of each repository in this process.
    const polls = instance.config.repos.map(({ name }) =>
      RepositoryPollView.make({
        repository: name,
        polledAt: Option.getOrNull(
          Option.map(
            Option.flatMap(
              Option.fromUndefinedOr(gitHubStatus.repositories.get(canonicalRepositoryName(name))),
              ({ completedAt }) => completedAt,
            ),
            DateTime.formatIso,
          ),
        ),
      }),
    );

    yield* Effect.logDebug("Built the operator desk", {
      running: allRunning.length,
      measured: usage.measured,
      tokens: usage.tokens,
      matches: matches.length,
      notMoving: notMoving.length,
      lastOutcomes: lastOutcomes.length,
      workers: workers.length,
    });
    return DeskView.make({
      running,
      notMoving: [...notMoving].filter(({ repository }) => visible(repository)).sort(stalledOrder),
      lastOutcomes,
      workers: permits(grants, "admin", InstanceScope.make()) ? workers : [],
      polls: polls.filter(({ repository }) => visible(repository)),
      usage,
    });
  });

  return { desk };
});

/** Builds the operator's desk from the engine's stores, the Loop matches, and the scheduler's slots. */
export class OperatorDesk extends Context.Service<
  OperatorDesk,
  {
    /** Returns the instance's desk, as described in `OperatorObservation.desk`. */
    readonly desk: (instance: LoadedInstance) => Effect.Effect<DeskView, RunStoreError>;
  }
>()("@usine/orchestrator/operator/desk/desk/OperatorDesk") {
  static readonly layer = Layer.effect(OperatorDesk, makeDesk).pipe(
    Layer.provide(LoopMatches.layer),
  );
}
