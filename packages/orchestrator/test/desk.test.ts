import { StreamName, PluginName } from "@usine/core/plugin";
import { noStepOutputs } from "./support/step-outputs.ts";
import { noMergeRecords } from "./support/merges.ts";
import { memoryWalkthroughReviewStoreLayer } from "../src/walkthrough-review/memory.ts";
import { noEffectApplications } from "./support/loop-labels.ts";
import { AttemptSummary } from "@usine/engine/run-reader";
import { RequestPermissions, RoleBinding, ProjectScope, GitHubUserId } from "@usine/core/access";
import { ProjectId } from "@usine/core/project";
import { configurationLayer } from "./support/configuration.ts";
import { fixedInstanceLayer } from "./support/current-instance.ts";
import type { CurrentInstance } from "../src/current-instance/current-instance.ts";
import { AttentionAcknowledgements } from "@usine/engine/attention";
import { PriorityValue } from "@usine/config/loop";
import { assert, describe, it } from "@effect/vitest";
import { AgentFile } from "@usine/config/agent";
import { UsineConfig } from "@usine/config/factory";
import { LaneName } from "@usine/config/board";
import { LoadedInstance } from "@usine/config/instance";
import { LoopFile, PromptTemplate } from "@usine/config/loop";
import { Trigger } from "@usine/config/stream";
import { Agent, AgentName, AgentPersona } from "@usine/core/agent";
import { Harness, BrainSpec, ModelId } from "@usine/core/agent/brain";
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
import {
  EnginePersistenceError,
  type RunStoreError,
  UnconfirmedStop,
  UnconfirmedStops,
} from "@usine/engine/engine";
import { LoopRuntimeState } from "@usine/engine/loop-control";
import { LoopSighting, RunReader, RunSnapshot, RunSummary } from "@usine/engine/run-reader";
import { TranscriptEntry, TranscriptSequence } from "@usine/engine/transcript";
import { Source } from "@usine/expression/expression-engine";
import { DateTime, Effect, Layer, Option, Schema } from "effect";
import { TestClock } from "effect/testing";
import { OperatorObservation } from "../src/operator/operator.ts";
import { UnconfirmedStopView } from "@usine/api/run";
import { gitHubPluginName } from "@usine/github/items";
import type { DeskView } from "@usine/api/desk";
import { SourceStatus } from "../src/plugins/source/status.ts";
import { GitHubItemNumber, gitHubItemKey } from "@usine/github/item";
import { celWithSources, sourceReportsLayer } from "./support/sources.ts";
import { type QueuedRun, WorkerStatus } from "../src/worker-status.ts";
import {
  emptyCycleBudgets,
  loopControlLayer,
  repositoryLabelProjectionReaderLayer,
} from "./support/polling.ts";
import { CycleBudgets } from "@usine/engine/cycle-budget";
import { catalogPools } from "./support/pools.ts";
import { issueStream } from "./support/streams.ts";

const time = (clock: string) => DateTime.makeUnsafe(`2026-10-20T${clock}.000Z`);
const repository = RepositoryName.make("basaltbytes/usine");
const brain = BrainSpec.make({
  harness: Harness.make("claude"),
  model: ModelId.make("claude-opus"),
  effort: "high",
});
const developer = AgentFile.make({
  name: AgentName.make("developer"),
  harness: brain.harness,
  model: brain.model,
  effort: brain.effort,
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
const review = labelled("review", "review");
const instance = Effect.gen(function* () {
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

const itemKey = (number: number) => gitHubItemKey(repository, number);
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

const attempt = (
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

const summary = (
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

const sighting = (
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

const canceledByOperator = RunState.Canceled.make({ reason: RunState.OperatorCanceled.make() });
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
const ask = CycleBudgetAsk.make({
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

const parent = ParentSession.make({
  id: AgentSessionId.make("parent"),
  agent: developer.name,
  brain,
});
const child = ChildSession.make({
  id: AgentSessionId.make("child"),
  parentId: parent.id,
  agent: AgentName.make("researcher"),
  brain,
});
const outbound = (
  sequence: number,
  at: string,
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
      sentAt: time(at),
      payload,
    }),
    receivedAt: time(at),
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
    "11:50:00",
    AttemptChannel.SessionEvent.make({
      event: TextOutput.make({ session: parent, text: "Tests" }),
    }),
  ),
  outbound(
    2,
    "11:55:00",
    AttemptChannel.WorkerUnresponsive.make({
      worker: WorkerName.make("local"),
      lastAnsweredAt: time("11:54:00"),
      reason: "No answer within 45 seconds",
    }),
  ),
  outbound(3, "11:56:00", retrying(1)),
  outbound(4, "11:57:00", retrying(2)),
];

/** Returns the token reports of an Attempt whose only session used `tokens` at a price of `usd`. */
const tokenReports = (attemptId: AttemptId, tokens: number, usd: number) =>
  Effect.succeed([
    outbound(
      1,
      "11:30:00",
      AttemptChannel.SessionEvent.make({
        event: SessionTokensUpdated.make({
          session: parent,
          totalTokens: TokenCount.make(tokens),
          costUsd: Option.some(UsdAmount.make(usd)),
          breakdown: Option.none(),
          longContext: Option.none(),
        }),
      }),
      attemptId,
    ),
  ]);

const deskLayer = (
  stopped: {
    readonly queued?: LoopSighting;
    readonly runs: ReadonlyArray<RunSummary>;
    readonly unconfirmed: ReadonlyArray<UnconfirmedStop>;
    /** Reads the token reports of an Attempt; without it, no Attempt has a report. */
    readonly reports?: (
      attemptId: AttemptId,
    ) => Effect.Effect<ReadonlyArray<TranscriptEntry>, RunStoreError>;
  } = { runs: [], unconfirmed: [] },
  current: Layer.Layer<CurrentInstance, Schema.SchemaError> = Layer.unwrap(
    Effect.map(instance, fixedInstanceLayer),
  ),
) => {
  const all = [...runs, ...stopped.runs];
  const reader = Layer.succeed(RunReader)({
    issueOrigin: () => Effect.succeedNone,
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
        : Effect.succeed(query.attemptId === AttemptId.make("running-8-attempt") ? transcript : []),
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
    preflights: Effect.succeed([
      {
        worker: WorkerName.make("local"),
        prerequisites: Option.some(passed("05:00:00")),
        harnesses: [
          { harness: Harness.make("claude"), check: passed("06:30:00") },
          {
            harness: Harness.make("codex"),
            check: {
              _tag: "Failed",
              checkedAt: time("06:00:00"),
              capability: Option.none(),
              message: "Codex is not logged in",
            },
          },
        ],
        containerLimits: Option.none(),
        findings: [],
        gatewayUpgrade: Option.none(),
      },
      {
        worker: WorkerName.make("spare"),
        prerequisites: Option.some(passed("05:00:00")),
        harnesses: [{ harness: Harness.make("claude"), check: passed("05:30:00") }],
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
        Layer.succeed(ItemProjectionReader)({
          get: () => Effect.die("the desk reads no single Item"),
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

describe("Operator desk", () => {
  it.effect(
    "names the other loop and run holding a queued event instead of awaiting a poll",
    () => {
      const blocker = summary("review-7", 7, RunState.Pending.make(), "09:00:00", [], review);
      const behind = { runId: blocker.run.id, loop: review.name };
      return Effect.gen(function* () {
        const desk = yield* (yield* OperatorObservation).desk;
        const stalled = desk.notMoving.filter(({ item }) => item.number === 7);
        assert.lengthOf(stalled, 1);
        const reason = stalled[0]?.reason;
        assert(reason?._tag === "BehindRun");
        assert.strictEqual(reason.loop, behind.loop);
        assert.strictEqual(reason.runId, behind.runId);
      }).pipe(
        Effect.provide(
          deskLayer({
            runs: [blocker],
            unconfirmed: [],
            queued: LoopSighting.make({ ...sighting(7, null), behind: Option.some(behind) }),
          }),
        ),
      );
    },
  );

  it.effect("says why each Item a Loop matches has no Attempt running on it", () =>
    Effect.gen(function* () {
      const desk = yield* (yield* OperatorObservation).desk;
      assert.deepStrictEqual(
        desk.notMoving.map(({ loop, item, reason }) => [item.number, loop, reason._tag]),
        [
          [3, "start-dev", "AwaitingApproval"],
          [2, "start-dev", "SuppressedForOperator"],
          [13, "start-dev", "ConfigurationHeld"],
          [5, "start-dev", "CycleBudgetUsedUp"],
          [17, "start-dev", "RunFailed"],
          [6, "start-dev", "RunFailed"],
          [1, "start-dev", "ClosedUnchanged"],
          [19, "review", "LoopPaused"],
          [18, "review", "LoopPaused"],
          [10, "review", "LoopPaused"],
          [4, "start-dev", "QueuedForWorker"],
          [16, "start-dev", "AwaitingPoll"],
          [15, "start-dev", "AwaitingPoll"],
          [14, "start-dev", "AwaitingPoll"],
          [7, "start-dev", "AwaitingPoll"],
        ],
      );
      const runOf = (number: number) => {
        const reason = desk.notMoving.find(({ item }) => item.number === number)?.reason;
        return reason !== undefined && "run" in reason ? reason.run.id : null;
      };
      assert.strictEqual(runOf(1), RunId.make("canceled-1"));
      assert.strictEqual(runOf(2), RunId.make("blocked-2"));
      assert.strictEqual(runOf(3), RunId.make("waiting-3"));
      assert.strictEqual(runOf(13), RunId.make("misconfigured-13"));
      const retriedWithCurrentAgent = (number: number) => {
        const reason = desk.notMoving.find(({ item }) => item.number === number)?.reason;
        assert(reason?._tag === "RunFailed");
        return reason.agentChangedSinceConfigurationFailure;
      };
      assert.isTrue(retriedWithCurrentAgent(17), "the Agent changed after a configuration failure");
      assert.isFalse(retriedWithCurrentAgent(6), "the Run failed on the Agent's work");
      const queuedReason = desk.notMoving.find(({ item }) => item.number === 4)?.reason;
      assert(queuedReason?._tag === "QueuedForWorker");
      assert.strictEqual(queuedReason.ahead, 2, "two queued Runs take a slot first");
      assert.strictEqual(queuedReason.priority, -1);
      const budget = desk.notMoving.find(({ item }) => item.number === 5)?.reason;
      assert(budget?._tag === "CycleBudgetUsedUp");
      assert.strictEqual(budget.ask.id, ask.id);
    }).pipe(Effect.provide(deskLayer())),
  );

  it.effect("gives each stalled Item the action that unblocks it, or none", () =>
    Effect.gen(function* () {
      const desk = yield* (yield* OperatorObservation).desk;
      assert.deepStrictEqual(
        desk.notMoving.map(({ item, action }): ReadonlyArray<Schema.Json> => {
          const number: number = item.number;
          return action?._tag === "Operation"
            ? [number, action.label, action.operation, action.parameters, action.can.allowed]
            : [number, action?._tag ?? null];
        }),
        [
          [3, "Approve", "usine.approve", { runId: "waiting-3" }, true],
          [
            2,
            "Mark resolved",
            "usine.resolve_failure",
            { runId: "blocked-2", attemptId: "blocked-2-attempt" },
            true,
          ],
          [13, "Retry", "usine.retry", { runId: "misconfigured-13" }, true],
          [5, "Reset cycle budget", "usine.reset_cycle_budget", { askId: ask.id }, true],
          [
            17,
            "Retry with current agent",
            "usine.retry_with_current_agent",
            { runId: "edited-17" },
            true,
          ],
          [6, "Retry", "usine.retry", { runId: "failed-6" }, true],
          [1, "Run again", "usine.run_again", { runId: "canceled-1" }, true],
          [19, "Resume", "usine.unpause", { loop: "review" }, true],
          [18, "Resume", "usine.unpause", { loop: "review" }, true],
          [10, "Resume", "usine.unpause", { loop: "review" }, true],
          // The factory, not a person, moves these Items on.
          [4, null],
          [16, null],
          [15, null],
          [14, null],
          [7, null],
        ],
      );
    }).pipe(Effect.provide(deskLayer())),
  );

  it.effect(
    "says that an Item's open Run waits for the stop of an earlier Attempt on the Item",
    () =>
      Effect.gen(function* () {
        const desk = yield* (yield* OperatorObservation).desk;
        const reason = desk.notMoving.find(({ item }) => item.number === 4)?.reason;
        assert(reason?._tag === "WaitingForStop");
        assert.strictEqual(reason.run.id, RunId.make("queued-4"));
        assert.deepStrictEqual(
          reason.stop,
          UnconfirmedStopView.make({
            runId: RunId.make("canceled-4"),
            attemptNumber: AttemptNumber.make(1),
            worker: WorkerName.make("local"),
          }),
        );
        assert.deepStrictEqual(
          desk.notMoving
            .filter(({ item }) => item.number === 4 || item.number === 7)
            .map(({ item, reason: { _tag } }) => [item.number, _tag]),
          [
            [4, "WaitingForStop"],
            [7, "AwaitingPoll"],
          ],
        );
      }).pipe(
        Effect.provide(
          deskLayer({
            runs: [
              summary("canceled-4", 4, canceledByOperator, "08:40:00", [
                attempt(
                  "canceled-4",
                  "08:41:00",
                  Option.some(AttemptCanceled.make()),
                  Option.some("08:45:00"),
                ),
              ]),
            ],
            unconfirmed: [
              UnconfirmedStop.make({
                attemptId: AttemptId.make("canceled-4-attempt"),
                runId: RunId.make("canceled-4"),
                loop: LoopName.make("another-loop"),
                itemKey: itemKey(4),
                worker: WorkerName.make("local"),
                reason: "cancel",
              }),
            ],
          }),
        ),
      ),
  );

  it.effect("keeps the ten newest authorized outcomes beyond a full page of hidden runs", () =>
    Effect.gen(function* () {
      const hidden = RepositoryName.make("acme/hidden");
      const second = RepositoryName.make("acme/second");
      const loaded = LoadedInstance.make({
        ...(yield* instance),
        loops: [],
        config: yield* Schema.decodeEffect(UsineConfig)({
          version: 2,
          repos: [{ name: repository }, { name: second }, { name: hidden }],
          projects: [
            { id: "visible", name: "Visible", repositories: [repository, second] },
            { id: "hidden", name: "Hidden", repositories: [hidden] },
          ],
        }),
      });
      const closed = Array.from({ length: 122 }, (_, index) => {
        const repo = index < 110 ? hidden : index % 2 === 0 ? repository : second;
        return RunSummary.make({
          ...summary(`recent-${index}`, index + 100, RunState.Succeeded.make(), "12:00:00"),
          repository: repo,
          itemKey: gitHubItemKey(repo, index + 100),
          closedAt: Option.some(DateTime.add(time("13:00:00"), { seconds: -index })),
        });
      });
      return yield* Effect.gen(function* () {
        const observation = yield* OperatorObservation;
        for (const role of ["viewer", "operator", "maintainer"] as const) {
          const grants = RoleBinding.make({
            name: role,
            member: GitHubUserId.make(1),
            role,
            scope: ProjectScope.make({ project: ProjectId.make("visible") }),
          }).permissions;
          const desk = yield* observation.desk.pipe(
            Effect.provideService(RequestPermissions, grants),
          );
          assert.deepStrictEqual(
            desk.lastOutcomes.map(({ run }) => run.id),
            closed.slice(110, 120).map(({ run }) => run.id),
          );
        }
        const empty = yield* observation.desk.pipe(Effect.provideService(RequestPermissions, []));
        assert.deepStrictEqual(empty.lastOutcomes, []);
        const admin = yield* observation.desk;
        assert.deepStrictEqual(
          admin.lastOutcomes.map(({ run }) => run.id),
          closed.slice(0, 10).map(({ run }) => run.id),
        );
      }).pipe(
        Effect.provide(deskLayer({ runs: closed, unconfirmed: [] }, fixedInstanceLayer(loaded))),
      );
    }),
  );

  it.effect("shows when the GitHub plugin last finished reading each repository", () =>
    Effect.gen(function* () {
      const observation = yield* OperatorObservation;
      const polls = (desk: DeskView) =>
        desk.polls.map(({ repository: name, polledAt }) => [name, polledAt]);
      const unread = yield* observation.desk;
      assert.deepStrictEqual(polls(unread), [[repository, null]]);

      yield* TestClock.setTime(time("11:59:00").pipe(DateTime.toEpochMillis));
      yield* (yield* SourceStatus).completed(gitHubPluginName, repository);
      const read = yield* observation.desk;
      assert.deepStrictEqual(polls(read), [[repository, "2026-10-20T11:59:00.000Z"]]);
    }).pipe(Effect.provide(Layer.merge(deskLayer(), SourceStatus.layer))),
  );

  it.effect(
    "leaves a running Run out of the usage for a caller who can't read its repository",
    () =>
      Effect.gen(function* () {
        const hidden = RepositoryName.make("acme/hidden");
        const loaded = LoadedInstance.make({
          ...(yield* instance),
          loops: [],
          config: yield* Schema.decodeEffect(UsineConfig)({
            version: 2,
            repos: [{ name: repository }, { name: hidden }],
            projects: [
              { id: "visible", name: "Visible", repositories: [repository] },
              { id: "hidden", name: "Hidden", repositories: [hidden] },
            ],
          }),
        });
        const hiddenRun = RunSummary.make({
          ...summary("running-hidden", 1, RunState.Running.make(), "11:00:00", [
            attempt("running-hidden", "11:01:00", Option.none()),
          ]),
          repository: hidden,
          itemKey: gitHubItemKey(hidden, 1),
        });
        const usageFor = (grants: RoleBinding["permissions"]) =>
          Effect.gen(function* () {
            const { usage } = yield* (yield* OperatorObservation).desk;
            return [usage.measured, usage.tokens, usage.cost?.usd ?? null];
          }).pipe(Effect.provideService(RequestPermissions, grants));
        yield* Effect.gen(function* () {
          const viewer = RoleBinding.make({
            name: "viewer",
            member: GitHubUserId.make(1),
            role: "viewer",
            scope: ProjectScope.make({ project: ProjectId.make("visible") }),
          }).permissions;
          // The two visible Runs are running-8 and running-20.
          const visible = yield* usageFor(viewer);
          assert.deepStrictEqual(visible, [2, 2_000, 1]);
          const desk = yield* (yield* OperatorObservation).desk;
          assert.deepStrictEqual(
            [desk.usage.measured, desk.usage.tokens, desk.usage.cost?.usd],
            [3, 1_002_000, 41],
          );
        }).pipe(
          Effect.provide(
            deskLayer(
              {
                runs: [hiddenRun],
                unconfirmed: [],
                reports: (attemptId) =>
                  attemptId === AttemptId.make("running-hidden-attempt")
                    ? tokenReports(attemptId, 1_000_000, 40)
                    : tokenReports(attemptId, 1_000, 0.5),
              },
              fixedInstanceLayer(loaded),
            ),
          ),
        );
      }),
  );

  it.effect("keeps the desk and the other Runs' usage when one Run's usage can't be read", () =>
    Effect.gen(function* () {
      const desk = yield* (yield* OperatorObservation).desk;
      assert.deepStrictEqual(
        desk.running.map(({ run }) => run.id),
        [RunId.make("running-8"), RunId.make("running-20")],
      );
      assert.deepStrictEqual(
        [desk.usage.measured, desk.usage.tokens, desk.usage.cost?.usd],
        [1, 1_000, 0.5],
      );
    }).pipe(
      Effect.provide(
        deskLayer({
          runs: [],
          unconfirmed: [],
          reports: (attemptId) =>
            attemptId === AttemptId.make("running-20-attempt")
              ? Effect.fail(
                  EnginePersistenceError.make({ operation: "read transcript", cause: "locked" }),
                )
              : tokenReports(attemptId, 1_000, 0.5),
        }),
      ),
    ),
  );
});
