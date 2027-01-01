import { StreamName, PluginName } from "@usine/core/plugin";
import { noStepOutputs } from "./step-outputs.ts";
import { memoryActivityLog } from "./activity.ts";
import { noMergeRecords } from "./merges.ts";
import { memoryWalkthroughReviewStoreLayer } from "../../src/walkthrough-review/memory.ts";
import { noEffectApplications } from "./loop-labels.ts";
import { AttemptSummary } from "@usine/engine/run-reader";
import { configurationLayer } from "./configuration.ts";
import { fixedInstanceLayer } from "./current-instance.ts";
import type { CurrentInstance } from "../../src/current-instance/current-instance.ts";
import { AttentionAcknowledgements } from "@usine/engine/attention";
import { PriorityValue } from "@usine/config/loop";
import { AgentFile } from "@usine/config/agent";
import { UsineConfig } from "@usine/config/factory";
import { LaneName } from "@usine/config/board";
import { LoadedInstance } from "@usine/config/instance";
import { LoopFile, PromptTemplate } from "@usine/config/loop";
import { Trigger } from "@usine/config/stream";
import { Agent, AgentName, AgentPersona } from "@usine/core/agent";
import { BillingPool } from "@usine/core/agent/pool";
import { Effort, Harness, BrainSpec, ModelId } from "@usine/core/agent/brain";
import {
  AgentSessionId,
  ChildSession,
  ParentSession,
  ProviderRetries,
  ProviderRetrying,
  SessionTokensUpdated,
  TextOutput,
  TokenCount,
  UsdAmount,
} from "@usine/core/agent/session";
import { Attempt, AttemptId, AttemptNumber, AttemptTask } from "@usine/core/attempt";
import * as AttemptChannel from "@usine/core/attempt/channel";
import { AgentFailure, BlockedFailure, ConfigurationFailure } from "@usine/core/attempt/failure";
import {
  AttemptCanceled,
  AttemptFailed,
  type AttemptOutcome,
  AttemptSucceeded,
} from "@usine/core/attempt/outcome";
import {
  CycleBudgetAsk,
  CycleBudgetAskId,
  CycleCount,
  CycleLimit,
  LoopCycleCount,
} from "@usine/core/cycle-budget";
import { DedupKey, Event, EventId } from "@usine/core/event";
import { LoopName } from "@usine/core/loop";
import {
  RepositoryName,
  RepositoryRevision,
  canonicalRepositoryName,
} from "@usine/core/repository";
import { Run, RunId } from "@usine/core/run";
import * as RunState from "@usine/core/run/state";
import { Step, StepName } from "@usine/core/step";
import { WorkerName } from "@usine/core/worker";
import {
  ItemContentHash,
  ItemProjection,
  ItemProjectionReader,
} from "@usine/engine/item-projection";
import { type RunStoreError, UnconfirmedStop, UnconfirmedStops } from "@usine/engine/engine";
import { LoopRuntimeState } from "@usine/engine/loop-control";
import { LoopSighting, RunReader, RunSnapshot, RunSummary } from "@usine/engine/run-reader";
import { TranscriptEntry, TranscriptSequence } from "@usine/engine/transcript";
import { Source } from "@usine/expression/expression-engine";
import { DateTime, Effect, Layer, Option, Schema } from "effect";
import { OperatorObservation } from "../../src/operator/operator.ts";
import { GitHubItemNumber, gitHubItemKey } from "@usine/github/item";
import { celWithSources, sourceReportsLayer } from "./sources.ts";
import { type QueuedRun, WorkerStatus } from "../../src/worker-status.ts";
import {
  emptyCycleBudgets,
  loopControlLayer,
  repositoryLabelProjectionReaderLayer,
} from "./polling.ts";
import { CycleBudgets } from "@usine/engine/cycle-budget";
import { catalogPools } from "./pools.ts";
import { issueStream } from "./streams.ts";

export const time = (clock: string) => DateTime.makeUnsafe(`2026-10-20T${clock}.000Z`);
export const repository = RepositoryName.make("basaltbytes/usine");
const brain = BrainSpec.make({
  harness: Harness.make("claude"),
  model: ModelId.make("claude-opus"),
  options: { effort: Effort.make("high") },
});
const developer = AgentFile.make({
  name: AgentName.make("developer"),
  harness: brain.harness,
  model: brain.model,
  options: { effort: brain.effort },
  persona: AgentPersona.make("Implement the issue."),
});
const labelled = (name: string, label: string) =>
  LoopFile.make({
    name: LoopName.make(name),
    trigger: Trigger.make({
      on: issueStream.name,
      if: Source.make(`item.labels.nodes.exists(label, label.name == "${label}")`),
    }),
    selector: Option.none(),
    approval: "none",
    step: StepName.make("run"),
    agent: developer.name,
    body: PromptTemplate.make("Work on it."),
  });
const startDev = labelled("start-dev", "ready");
export const review = labelled("review", "review");
export const instance = Effect.gen(function* () {
  const decodedValue1 = yield* Schema.decodeEffect(UsineConfig)({
    version: 1,
    repos: [{ name: repository }],
    workers: [
      { name: "local", kind: "local", max_concurrent_attempts: 2 },
      { name: "spare", kind: "local", max_concurrent_attempts: 1, paused: true },
      { name: "fresh", kind: "local", max_concurrent_attempts: 1 },
    ],
  });
  return LoadedInstance.make({
    config: decodedValue1,
    agents: [developer],
    invalidAgents: [],
    loops: [startDev, review],
    quarantinedLoops: [],
    warnings: [],
  });
});

export const itemKey = (number: number) => gitHubItemKey(repository, number);
const issue = (number: number, labels: ReadonlyArray<string>, gone = false) =>
  ItemProjection.make({
    itemKey: itemKey(number),
    repository: Option.some(repository),
    source: PluginName.make("github"),
    stream: StreamName.make("github.issue"),
    ordinal: GitHubItemNumber.make(number),
    contentHash: ItemContentHash.make(`issue-${number}`),
    payload: {
      number,
      title: `Issue ${number}`,
      body: "",
      url: `https://github.com/basaltbytes/usine/issues/${number}`,
      state: "OPEN",
      stateReason: null,
      createdAt: "2026-10-19T10:00:00Z",
      updatedAt: "2026-10-19T12:00:00Z",
      closedAt: null,
      author: { login: "PhilDL" },
      issueType: null,
      milestone: null,
      labels: { totalCount: labels.length, nodes: labels.map((name) => ({ name })) },
      assignees: { totalCount: 0, nodes: [] },
      comments: { totalCount: 0, nodes: [] },
      closedByPullRequestsReferences: { totalCount: 0, nodes: [] },
    },
    goneAt: gone ? Option.some(time("09:00:00")) : Option.none(),
  });

const agent = Agent.make({
  name: developer.name,
  brain,
  persona: developer.persona,
});

export const attempt = (
  run: string,
  startedAt: string,
  outcome: Option.Option<AttemptOutcome>,
  endedAt: Option.Option<string> = Option.none(),
) =>
  Attempt.make({
    id: AttemptId.make(`${run}-attempt`),
    runId: RunId.make(run),
    stepName: StepName.make("run"),
    worker: WorkerName.make("local"),
    number: AttemptNumber.make(1),
    brain,
    task: AttemptTask.make("Work on it."),
    agent: developer.name,
    operatorIntervened: false,
    parentModel: Option.none(),
    startedAt: time(startedAt),
    outcome,
    endedAt: Option.map(endedAt, time),
    salvage: Option.none(),
  });

export const summary = (
  id: string,
  item: number,
  state: RunState.RunState,
  openedAt: string,
  attempts: ReadonlyArray<Attempt> = [],
  loop: LoopFile = startDev,
) =>
  RunSummary.make({
    itemKey: itemKey(item),
    run: Run.make({
      id: RunId.make(id),
      eventId: EventId.make(`event-${id}`),
      loop: loop.name,
      state,
      openedAt: time(openedAt),
    }),
    pullRequestUrl: null,
    attempts: attempts.map((attempt) => AttemptSummary.make(attempt)),
    resolvedFailureAttemptId: Option.none(),
    closedAt: Option.none(),
    approval: Option.none(),
    runAgain: Option.none(),
    repository,
    agent,
  });

export const sighting = (
  item: number,
  run: string | null,
  suppressedBy: string | null = null,
  loop: LoopFile = startDev,
) =>
  LoopSighting.make({
    loop: loop.name,
    itemKey: itemKey(item),
    event: Option.some(EventId.make(`event-${run ?? item}`)),
    run: Option.map(Option.fromNullishOr(run), RunId.make),
    suppressedBy: Option.map(Option.fromNullishOr(suppressedBy), RunId.make),
  });

export const canceledByOperator = RunState.Canceled.make({
  reason: RunState.OperatorCanceled.make(),
});
/** The snapshots that the desk reads with `RunReader.inspect`, by Run. */
const snapshots = new Map<RunId, RunSnapshot>();
/**
 * Returns a failed Run of `item` whose only Attempt failed on the configuration of `runAgent`, and
 * records its snapshot.
 */
const misconfigured = (
  id: string,
  item: number,
  openedAt: string,
  { runAgent = agent, resolved = false }: { runAgent?: Agent; resolved?: boolean } = {},
) => {
  const failed = attempt(
    id,
    openedAt,
    Option.some(
      AttemptFailed.make({
        failure: ConfigurationFailure.make({
          agent: runAgent.name,
          harness: runAgent.brain.harness,
          model: runAgent.brain.model,
          message: `Claude has no model "${runAgent.brain.model}"`,
        }),
      }),
    ),
    Option.some(openedAt),
  );
  const resolvedFailureAttemptId = resolved ? Option.some(failed.id) : Option.none();
  const summarized = RunSummary.make({
    ...summary(id, item, RunState.Failed.make(), openedAt, [failed]),
    resolvedFailureAttemptId,
    agent: runAgent,
  });
  snapshots.set(
    summarized.run.id,
    RunSnapshot.make({
      event: Event.make({
        id: summarized.run.eventId,
        dedupKey: DedupKey.make(summarized.run.eventId),
        payload: { number: item },
        receivedAt: time(openedAt),
      }),
      itemKey: summarized.itemKey,
      run: summarized.run,
      step: Step.make({
        runId: summarized.run.id,
        name: StepName.make("run"),
        result: Option.none(),
      }),
      attempts: [failed],
      resolvedFailureAttemptId,
      closedAt: Option.none(),
      approval: Option.none(),
      runAgain: Option.none(),
      repository,
      revision: RepositoryRevision.make("main"),
      task: AttemptTask.make("Work on it."),
      agent: runAgent,
      openedWith: runAgent,
      permissions: "write",
    }),
  );
  return summarized;
};
const items = [
  issue(1, ["ready"]),
  issue(2, ["ready"]),
  issue(3, ["ready"]),
  issue(4, ["ready"]),
  issue(5, ["ready"]),
  issue(6, ["ready"]),
  issue(7, ["ready"]),
  issue(8, ["ready"]),
  issue(9, ["bug"]),
  issue(10, ["review"]),
  issue(11, ["done"]),
  issue(12, ["ready"], true),
  issue(13, ["ready"]),
  issue(14, ["ready"]),
  issue(15, ["ready"]),
  issue(16, ["ready"]),
  issue(17, ["ready"]),
  issue(18, ["review"]),
  issue(19, ["review"]),
  issue(20, ["review"]),
];
const runs = [
  summary("canceled-1", 1, canceledByOperator, "08:00:00", [
    attempt("canceled-1", "08:01:00", Option.some(AttemptCanceled.make()), Option.some("08:20:00")),
  ]),
  summary("blocked-2", 2, RunState.Failed.make(), "08:30:00", [
    attempt(
      "blocked-2",
      "08:31:00",
      Option.some(
        AttemptFailed.make({ failure: BlockedFailure.make({ message: "Main is red." }) }),
      ),
      Option.some("08:50:00"),
    ),
  ]),
  summary("waiting-3", 3, RunState.Waiting.make(), "09:00:00"),
  summary("queued-4", 4, RunState.Queued.make(), "09:10:00"),
  // Queued for a worker while its Loop is paused.
  summary("held-18", 18, RunState.Queued.make(), "09:15:00", [], review),
  // Held for a retry while its Loop is paused: its last Attempt failed and the Run stays open.
  summary(
    "retry-19",
    19,
    RunState.Running.make(),
    "09:16:00",
    [
      attempt(
        "retry-19",
        "09:17:00",
        Option.some(AttemptFailed.make({ failure: AgentFailure.make({ message: "Timed out." }) })),
        Option.some("09:18:00"),
      ),
    ],
    review,
  ),
  // Its Attempt still runs while its Loop is paused, so the Item moves.
  summary(
    "running-20",
    20,
    RunState.Running.make(),
    "09:16:00",
    [attempt("running-20", "09:17:00", Option.none())],
    review,
  ),
  summary("failed-6", 6, RunState.Failed.make(), "09:20:00", [
    attempt(
      "failed-6",
      "09:21:00",
      Option.some(AttemptFailed.make({ failure: AgentFailure.make({ message: "No login." }) })),
      Option.some("09:40:00"),
    ),
  ]),
  misconfigured("misconfigured-13", 13, "09:50:00"),
  // The operator marked the configuration failure resolved.
  misconfigured("resolved-14", 14, "09:50:00", { resolved: true }),
  // A newer Run of the Loop on the Item succeeded.
  misconfigured("misconfigured-15", 15, "09:50:00"),
  summary("succeeded-15", 15, RunState.Succeeded.make(), "09:55:00", [
    attempt(
      "succeeded-15",
      "09:56:00",
      Option.some(AttemptSucceeded.make()),
      Option.some("09:58:00"),
    ),
  ]),
  // The operator edited the Agent since the Run failed.
  misconfigured("edited-16", 16, "09:50:00", {
    runAgent: Agent.make({
      ...agent,
      brain: BrainSpec.make({ ...brain, model: ModelId.make("claude-old") }),
    }),
  }),
  // The operator edited the Agent since the Run failed, and no Event waits behind it.
  misconfigured("edited-17", 17, "09:50:00", {
    runAgent: Agent.make({
      ...agent,
      brain: BrainSpec.make({ ...brain, model: ModelId.make("claude-old") }),
    }),
  }),
  summary("running-8", 8, RunState.Running.make(), "11:00:00", [
    attempt("running-8", "11:01:00", Option.none()),
  ]),
  summary("canceled-9", 9, canceledByOperator, "07:00:00", [
    attempt("canceled-9", "07:01:00", Option.some(AttemptCanceled.make()), Option.some("07:30:00")),
  ]),
  summary("succeeded-11", 11, RunState.Succeeded.make(), "10:00:00", [
    attempt(
      "succeeded-11",
      "10:01:00",
      Option.some(AttemptSucceeded.make()),
      Option.some("10:45:00"),
    ),
  ]),
  summary(
    "superseded-11",
    11,
    RunState.Canceled.make({
      reason: RunState.Superseded.make({ by: EventId.make("event-later") }),
    }),
    "10:50:00",
  ),
];
const sightings = [
  sighting(1, "canceled-1"),
  sighting(2, "blocked-2", "blocked-2"),
  sighting(3, "waiting-3"),
  sighting(4, "queued-4"),
  sighting(5, null),
  sighting(6, "failed-6"),
  sighting(8, "running-8"),
  sighting(9, "canceled-9"),
  // The held Event has no Run.
  sighting(13, null),
  sighting(14, null),
  sighting(15, null),
  sighting(16, null),
  sighting(17, "edited-17"),
  sighting(18, "held-18", null, review),
  sighting(19, "retry-19", null, review),
  sighting(20, "running-20", null, review),
];
export const ask = CycleBudgetAsk.make({
  id: CycleBudgetAskId.make("event-budget-5"),
  itemKey: itemKey(5),
  repository,
  loop: startDev.name,
  limit: CycleLimit.make(3),
  counts: [
    LoopCycleCount.make({
      loop: startDev.name,
      admitted: CycleCount.make(3),
      completed: CycleCount.make(3),
    }),
  ],
});

export const parent = ParentSession.make({
  id: AgentSessionId.make("parent"),
  agent: developer.name,
  brain,
});
export const child = ChildSession.make({
  id: AgentSessionId.make("child"),
  parentId: parent.id,
  agent: AgentName.make("researcher"),
  brain,
});
export const outbound = (
  sequence: number,
  at: DateTime.Utc,
  payload: AttemptChannel.OutboundPayload,
  attemptId = AttemptId.make("running-8-attempt"),
) =>
  TranscriptEntry.make({
    sequence: TranscriptSequence.make(sequence),
    attemptId,
    direction: "outbound",
    envelope: AttemptChannel.OutboundEnvelope.make({
      version: AttemptChannel.PROTOCOL_VERSION,
      attemptId,
      sequence: AttemptChannel.Sequence.make(sequence),
      sentAt: at,
      payload,
    }),
    receivedAt: at,
  });
const retrying = (retries: number) =>
  AttemptChannel.SessionEvent.make({
    event: ProviderRetrying.make({
      session: child,
      message: "Reconnecting... waiting for network",
      retries: ProviderRetries.make(retries),
    }),
  });
const transcript = [
  outbound(
    1,
    time("11:50:00"),
    AttemptChannel.SessionEvent.make({
      event: TextOutput.make({ session: parent, text: "Tests" }),
    }),
  ),
  outbound(
    2,
    time("11:55:00"),
    AttemptChannel.WorkerUnresponsive.make({
      worker: WorkerName.make("local"),
      lastAnsweredAt: time("11:54:00"),
      reason: "No answer within 45 seconds",
    }),
  ),
  outbound(3, time("11:56:00"), retrying(1)),
  outbound(4, time("11:57:00"), retrying(2)),
];

/** What one session of an Attempt reported. */
interface SessionReport {
  readonly tokens: number;
  /** The price that the harness reported, or `null` for none. */
  readonly usd: number | null;
  /** The pool that paid for the session; `claudePlan` by default, whose prices are estimates. */
  readonly pool?: "apiKeys" | "claudePlan";
}

/** Returns the token reports of an Attempt, one for each of `sessions`. */
export const sessionReports = (attemptId: AttemptId, sessions: ReadonlyArray<SessionReport>) =>
  sessions.map(({ tokens, usd, pool = "claudePlan" }, index) =>
    outbound(
      index + 1,
      time("11:30:00"),
      AttemptChannel.SessionEvent.make({
        event: SessionTokensUpdated.make({
          session: ParentSession.make({
            ...parent,
            id: AgentSessionId.make(`session-${index + 1}`),
            pool: Option.some(BillingPool.make(pool)),
          }),
          totalTokens: TokenCount.make(tokens),
          costUsd: Option.map(Option.fromNullishOr(usd), UsdAmount.make),
          breakdown: Option.none(),
          longContext: Option.none(),
        }),
      }),
      attemptId,
    ),
  );

/** Returns the token reports of an Attempt whose only session used `tokens` at a price of `usd`. */
export const tokenReports = (attemptId: AttemptId, tokens: number, usd: number) =>
  Effect.succeed(sessionReports(attemptId, [{ tokens, usd }]));

export const deskLayer = (
  stopped: {
    readonly queued?: LoopSighting;
    readonly runs: ReadonlyArray<RunSummary>;
    readonly unconfirmed: ReadonlyArray<UnconfirmedStop>;
    /** Reads the token reports of an Attempt; without it, no Attempt has a report. */
    readonly reports?: (
      attemptId: AttemptId,
    ) => Effect.Effect<ReadonlyArray<TranscriptEntry>, RunStoreError>;
    /** The transcript of the Attempt of `running-8`, in place of its text and connectivity rows. */
    readonly transcript?: ReadonlyArray<TranscriptEntry>;
    /** Reads one stored Item; without it, a read of one Item fails the test. */
    readonly item?: ItemProjectionReader["Service"]["get"];
  } = { runs: [], unconfirmed: [] },
  current: Layer.Layer<CurrentInstance, Schema.SchemaError> = Layer.unwrap(
    Effect.map(instance, fixedInstanceLayer),
  ),
) => {
  const all = [...runs, ...stopped.runs];
  const reader = Layer.succeed(RunReader)({
    openingRuns: () => Effect.succeed(new Map()),
    runForEvent: () => Effect.die("unused"),
    ciFixRuns: () => Effect.succeed(new Map()),
    latestPoolRateLimits: Effect.succeed([]),
    inspect: (runId) => {
      const snapshot = snapshots.get(runId);
      return snapshot === undefined
        ? Effect.die(`the desk reads no snapshot of ${runId}`)
        : Effect.succeed(snapshot);
    },
    summary: () => Effect.die("unused"),
    evidence: () => Effect.die("unused"),
    list: () => Effect.succeed(all),
    closed: ({ limit, repositories }) =>
      Effect.succeed(
        all
          .filter(
            ({ run, repository }) =>
              !RunState.isOpen(run.state) &&
              (repositories === undefined ||
                repositories.some(
                  (name) => canonicalRepositoryName(name) === canonicalRepositoryName(repository),
                )),
          )
          .sort(
            (left, right) =>
              DateTime.toEpochMillis(Option.getOrElse(right.closedAt, () => right.run.openedAt)) -
              DateTime.toEpochMillis(Option.getOrElse(left.closedAt, () => left.run.openedAt)),
          )
          .slice(0, limit),
      ),
    closedSince: () => Effect.die("unused"),
    board: () => Effect.die("unused"),
    forItems: (keys) => Effect.succeed(all.filter(({ itemKey }) => keys.includes(itemKey))),
    events: () => Effect.die("unused"),
    revision: Effect.die("unused"),
    transcript: (query) =>
      query._tag === "TranscriptUsageQuery" && stopped.reports !== undefined
        ? stopped.reports(query.attemptId)
        : Effect.succeed(
            query.attemptId === AttemptId.make("running-8-attempt")
              ? (stopped.transcript ?? transcript)
              : [],
          ),
    attemptsByWorker: Effect.die("unused"),
    sightings: (keys) =>
      Effect.succeed(
        [...(stopped.queued === undefined ? [] : [stopped.queued]), ...sightings].filter(
          ({ itemKey }) => keys.includes(itemKey),
        ),
      ),
  });
  // The desk reads when the GitHub source last read each repository from the status reports.
  const reports = sourceReportsLayer();
  const passed = (clock: string) => ({ _tag: "Passed" as const, checkedAt: time(clock) });
  const queued = (runId: string, number: number, ahead: number): QueuedRun => ({
    runId: RunId.make(runId),
    loop: LoopName.make("review"),
    itemKey: itemKey(number),
    position: {
      priority: PriorityValue.make(-1),
      lane: Option.some({ name: LaneName.make("Review"), number: 3 }),
    },
    ahead,
  });
  const slots = Layer.succeed(WorkerStatus)({
    checking: Effect.succeed(new Set()),
    runPreflight: () => Effect.die("unused"),
    unavailable: Effect.succeed([]),
    startupFailures: Effect.succeed([]),
    slots: Effect.succeed([
      { worker: WorkerName.make("local"), capacity: 2, leased: 1 },
      { worker: WorkerName.make("spare"), capacity: 1, leased: 0 },
    ]),
    queue: Effect.succeed([
      queued("review-20", 20, 0),
      queued("review-21", 21, 1),
      queued("queued-4", 4, 2),
    ]),
    machines: Effect.succeed([]),
    machineStarts: Effect.succeed([]),
    provisioning: Effect.succeed([]),
    reconnecting: Effect.succeed([
      { runId: RunId.make("running-8"), worker: WorkerName.make("local"), error: "lost contact" },
    ]),
    imageDigests: Effect.succeed(new Map()),
    preflights: Effect.succeed([
      {
        worker: WorkerName.make("local"),
        prerequisites: Option.some(passed("05:00:00")),
        harnesses: [
          { harness: Harness.make("claude"), check: passed("06:30:00"), models: [] },
          {
            harness: Harness.make("codex"),
            check: {
              _tag: "Failed",
              checkedAt: time("06:00:00"),
              capability: Option.none(),
              message: "Codex is not logged in",
            },
            models: [],
          },
        ],
        containerLimits: Option.none(),
        findings: [],
        gatewayUpgrade: Option.none(),
      },
      {
        worker: WorkerName.make("spare"),
        prerequisites: Option.some(passed("05:00:00")),
        harnesses: [{ harness: Harness.make("claude"), check: passed("05:30:00"), models: [] }],
        containerLimits: Option.none(),
        findings: [],
        gatewayUpgrade: Option.none(),
      },
    ]),
  });
  return OperatorObservation.layer.pipe(
    Layer.provide(memoryWalkthroughReviewStoreLayer),
    Layer.provide(current),
    Layer.provide(catalogPools),
    Layer.provide(configurationLayer),
    Layer.provide(
      Layer.mock(AttentionAcknowledgements)({
        list: Effect.succeed([]),
        prune: () => Effect.void,
      }),
    ),
    Layer.provide(
      Layer.mergeAll(
        reader,
        reports,
        slots,
        Layer.succeed(CycleBudgets)({ ...emptyCycleBudgets, asks: Effect.succeed([ask]) }),
        noEffectApplications,
        noStepOutputs,
        noMergeRecords,
        memoryActivityLog(),
        Layer.succeed(ItemProjectionReader)({
          get:
            stopped.item ?? ((key) => Effect.die(`the desk reads no single Item, such as ${key}`)),
          list: () => Effect.succeed(items),
          target: (id) => Effect.succeed({ kind: "item", id }),
          unsettled: () => Effect.die("the desk reads no unsettled items"),
        }),
        loopControlLayer([LoopRuntimeState.make({ loop: review.name, paused: true })]),
        repositoryLabelProjectionReaderLayer,
        celWithSources,
        Layer.succeed(UnconfirmedStops)({ list: Effect.succeed(stopped.unconfirmed) }),
      ),
    ),
  );
};
