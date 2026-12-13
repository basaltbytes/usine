import { EffectApplications, EffectRunner } from "@usine/engine/effects";
import { noStepOutputs } from "./step-outputs.ts";
import { memoryWalkthroughReviewStoreLayer } from "../../src/walkthrough-review/memory.ts";
import { noEffectApplications } from "./loop-labels.ts";
import { catalog } from "@usine/agents/harness";
import { BillingPools } from "@usine/core/agent/pool";
import { idleCiMonitor } from "./ci.ts";
import { boardHistory } from "./run-reader.ts";
import { RoleBinding, ProjectScope, GitHubUserId } from "@usine/core/access";
import { StreamName, PluginName } from "@usine/core/plugin";
import { ProjectId } from "@usine/core/project";
import { testAppLayer } from "./github-app.ts";
import { GitHubIdentity } from "@usine/github/identity";
import { GitHubApp } from "@usine/github/github-app";
import { configurationLayer } from "./configuration.ts";
import { fixedInstanceLayer } from "./current-instance.ts";
import { AttentionAcknowledgements, type AttentionAcknowledgement } from "@usine/engine/attention";
import { type BoardMoveRecord, BoardMoves } from "@usine/engine/board-moves";
import { CycleBudgets } from "@usine/engine/cycle-budget";
import { Harness, BrainSpec, ModelId } from "@usine/core/agent/brain";
import { AgentName, Agent, AgentPersona } from "@usine/core/agent";
import { AttemptId, Attempt, AttemptNumber, AttemptTask } from "@usine/core/attempt";
import { DedupKey, EventId, Event } from "@usine/core/event";
import { ItemKey, ItemRef, sourceItemKey } from "@usine/core/item";
import { GitHubItemNumber } from "@usine/github/item";
import { RepositoryName, RepositoryRevision } from "@usine/core/repository";
import { RunId, Run } from "@usine/core/run";
import { ApprovalSource } from "@usine/core/run/approval";
import { StepName, Step } from "@usine/core/step";
import { WorkerName } from "@usine/core/worker";
import { AgentFile } from "@usine/config/agent";
import { GitHubLabelName } from "@usine/core/label";
import { Trigger } from "@usine/config/stream";
import { LoadedInstance } from "@usine/config/instance";
import { LoopFile, PromptTemplate } from "@usine/config/loop";
import { LoopName } from "@usine/core/loop";
import { UsineConfig } from "@usine/config/factory";
import {
  AgentSessionId,
  ChildSession,
  ParentSession,
  SessionTokensUpdated,
  TextOutput,
  TokenBreakdown,
  TokenCount,
  ToolStarted,
  UsdAmount,
} from "@usine/core/agent/session";
import * as AttemptChannel from "@usine/core/attempt/channel";
import * as RunState from "@usine/core/run/state";
import {
  CapacityWait,
  EnginePersistenceError,
  RunEngine,
  UnconfirmedStop,
  UnconfirmedStops,
  UpgradeDrain,
} from "@usine/engine/engine";
import {
  ItemContentHash,
  ItemProjection,
  ItemProjectionReader,
} from "@usine/engine/item-projection";
import { LoopControl, LoopRuntimeState } from "@usine/engine/loop-control";
import {
  CiFixRun,
  ProjectionRevision,
  RunEvent,
  RunSnapshot,
  RunReader,
  summarizeRun,
  WorkerAttempts,
} from "@usine/engine/run-reader";
import {
  TranscriptEntry,
  type TranscriptQuery,
  TranscriptSequence,
} from "@usine/engine/transcript";
import {
  RepositoryLabelProjection,
  RepositoryLabelProjectionReader,
} from "@usine/engine/repository-label-projection";
import { GitHubItemHistory } from "@usine/github/item-history";
import { GitHubItemWriter, type ItemLabelMutation } from "@usine/github/item-writer";
import { GitHubMerges } from "@usine/github/merge";
import type { PullRequestMerges } from "@usine/engine/pull-request-merges";
import { noMerging } from "./merges.ts";
import { Source } from "@usine/expression/expression-engine";
import { DateTime, Effect, Layer, Match, Option, Ref, Schema } from "effect";
import { Operator } from "../../src/operator/operator.ts";
import {
  type GitHubCycle,
  type GitHubLabelFinding,
  type GitHubPollFailure,
} from "./github-failures.ts";
import { type GitHubTokenRecord } from "../../src/github-client/token.ts";
import { CiReconciler } from "../../src/ci/reconciler.ts";
import { PluginRegistry } from "../../src/plugins/registry.ts";
import { shippedPlugins } from "./shipped-plugins.ts";
import { SourceFailureReport } from "@usine/plugin/host";
import { SourceFailures } from "../../src/plugins/source/failures.ts";
import { testPlugin } from "../plugins/support.ts";
import { cycleFailuresLayer, refreshingSourcesLayer, sourceReportsLayer } from "./sources.ts";
import { WorkerStatus } from "../../src/worker-status.ts";
import { noCycleBudgets } from "./polling.ts";
import { memoryLoopSubscriptions } from "./intake.ts";
import { TriggerSources } from "../../src/plugins/supervisor.ts";
import { celWithStreams, issueStream } from "./streams.ts";

/** Returns `cycle`, the failures of a poll cycle of the GitHub plugin. */
export const pollCycle = (cycle: GitHubCycle): GitHubCycle => cycle;
/** Returns `failure`, a repository's poll failure that the GitHub plugin reports. */
export const pollFailed = (failure: GitHubPollFailure): GitHubPollFailure => failure;
/** Returns `finding`, a label that the GitHub plugin reports it couldn't create. */
export const labelNotCreated = (finding: GitHubLabelFinding): GitHubLabelFinding => finding;
export const now = DateTime.makeUnsafe("2026-08-31T12:00:00.000Z");
export const runId = RunId.make("run-operator-test");
export const attemptId = AttemptId.make("attempt-operator-test");
export const loopName = LoopName.make("review-issue");

export const repository = RepositoryName.make("basaltbytes/usine");
export const itemKey = ItemKey.make("github:basaltbytes/usine:31");
const alertSource = PluginName.make("alerts");
export const alertKey = sourceItemKey(alertSource, ["storage"]);
const alertProjection = ItemProjection.make({
  itemKey: alertKey,
  repository: Option.none(),
  source: alertSource,
  stream: StreamName.make("alerts.disk"),
  ordinal: 1,
  contentHash: ItemContentHash.make("disk"),
  payload: { title: "Storage full" },
});
export const brain = BrainSpec.make({
  harness: Harness.make("codex"),
  model: ModelId.make("gpt-5.6-sol"),
  effort: "high",
});

const config = Schema.decodeEffect(UsineConfig)({
  version: 1,
  repos: [
    {
      name: repository,
      lanes: [
        { name: "Ready", sources: [{ label: "ready" }] },
        {
          name: "In review",
          sources: [{ label: "ready-for-review" }, { state: "pr-open" }],
        },
      ],
    },
  ],
});
export const agentFile = AgentFile.make({
  name: AgentName.make("developer"),
  harness: brain.harness,
  model: brain.model,
  effort: brain.effort,
  persona: AgentPersona.make("Review the issue."),
});
export const loop = LoopFile.make({
  name: loopName,
  trigger: Trigger.make({ on: issueStream.name, if: Source.make("true") }),
  selector: Option.none(),
  approval: "required",
  step: StepName.make("run"),
  agent: agentFile.name,
  body: PromptTemplate.make("Review it."),
});
export const instance = Effect.gen(function* () {
  const fixtureConfig = yield* config;
  return LoadedInstance.make({
    config: fixtureConfig,
    agents: [agentFile],
    invalidAgents: [],
    loops: [loop],
    quarantinedLoops: [],
    warnings: [],
  });
});
/** The fixture instance as the current instance. */
export const fixtureCurrentInstance = Layer.unwrap(Effect.map(instance, fixedInstanceLayer));
export const snapshot = RunSnapshot.make({
  resolvedFailureAttemptId: Option.none(),
  closedAt: Option.none(),
  approval: Option.none(),
  runAgain: Option.none(),
  event: Event.make({
    id: EventId.make("event-operator-test"),
    dedupKey: DedupKey.make("event-operator-test"),
    payload: { number: 31 },
    receivedAt: now,
  }),
  itemKey,
  run: Run.make({
    id: runId,
    eventId: EventId.make("event-operator-test"),
    loop: loopName,
    state: RunState.Waiting.make(),
    openedAt: now,
  }),
  step: Step.make({
    runId,
    name: StepName.make("run"),
    result: Option.none(),
  }),
  attempts: [
    Attempt.make({
      task: AttemptTask.make("Review issue 31."),
      agent: agentFile.name,
      operatorIntervened: false,
      id: attemptId,
      runId,
      stepName: StepName.make("run"),
      worker: WorkerName.make("local"),
      number: AttemptNumber.make(1),
      brain,
      parentModel: Option.none(),
      startedAt: now,
      outcome: Option.none(),
      endedAt: Option.none(),
      salvage: Option.none(),
    }),
  ],
  repository,
  revision: RepositoryRevision.make("main"),
  task: AttemptTask.make("Review issue 31."),
  agent: Agent.make({
    name: agentFile.name,
    brain,
    persona: agentFile.persona,
  }),
  permissions: "write",
});

export const parent = ParentSession.make({
  id: AgentSessionId.make("parent-session"),
  agent: agentFile.name,
  brain,
});
export const child = ChildSession.make({
  id: AgentSessionId.make("child-session"),
  parentId: parent.id,
  agent: AgentName.make("researcher"),
  brain,
});
export const transcript = [
  TranscriptEntry.make({
    sequence: TranscriptSequence.make(1),
    attemptId,
    direction: "outbound",
    envelope: AttemptChannel.OutboundEnvelope.make({
      version: AttemptChannel.PROTOCOL_VERSION,
      attemptId,
      sequence: AttemptChannel.Sequence.make(1),
      sentAt: now,
      payload: AttemptChannel.SessionEvent.make({
        event: TextOutput.make({ session: parent, text: "Parent update" }),
      }),
    }),
    receivedAt: now,
  }),
  TranscriptEntry.make({
    sequence: TranscriptSequence.make(2),
    attemptId,
    direction: "outbound",
    envelope: AttemptChannel.OutboundEnvelope.make({
      version: AttemptChannel.PROTOCOL_VERSION,
      attemptId,
      sequence: AttemptChannel.Sequence.make(2),
      sentAt: now,
      payload: AttemptChannel.SessionEvent.make({
        event: ToolStarted.make({
          session: child,
          callId: "call-1",
          tool: "search",
          input: { issue: 31 },
        }),
      }),
    }),
    receivedAt: now,
  }),
  ...Array.from({ length: 500 }, (_, index) => {
    const sequence = index + 3;
    return TranscriptEntry.make({
      sequence: TranscriptSequence.make(sequence),
      attemptId,
      direction: "outbound",
      envelope: AttemptChannel.OutboundEnvelope.make({
        version: AttemptChannel.PROTOCOL_VERSION,
        attemptId,
        sequence: AttemptChannel.Sequence.make(sequence),
        sentAt: now,
        payload: AttemptChannel.SessionEvent.make({
          event: TextOutput.make({
            session: parent,
            text: `Parent update ${sequence}`,
          }),
        }),
      }),
      receivedAt: now,
    });
  }),
];

export const retryAttemptId = AttemptId.make("running-retry");
const sessionOf = (
  id: string,
  harness: BrainSpec["harness"],
  model: string,
  agent: string,
): ParentSession | ChildSession => {
  const sessionBrain = BrainSpec.make({ harness, model: ModelId.make(model), effort: "high" });
  return harness === "pi"
    ? ParentSession.make({
        id: AgentSessionId.make(id),
        agent: agentFile.name,
        brain: sessionBrain,
      })
    : ChildSession.make({
        id: AgentSessionId.make(id),
        parentId: AgentSessionId.make(`parent-of-${id}`),
        agent: AgentName.make(agent),
        brain: sessionBrain,
      });
};
const apiParent = sessionOf("api-parent", Harness.make("pi"), "openai/gpt-5.5", "developer");
const claudeChild = sessionOf(
  "claude-child",
  Harness.make("claude"),
  "claude-opus-4-7",
  "developer",
);
const planParent = sessionOf(
  "plan-parent",
  Harness.make("pi"),
  "openai-codex/gpt-5.5",
  "developer",
);
export const codexChild = sessionOf(
  "codex-child",
  Harness.make("codex"),
  "gpt-5.6-sol",
  "reviewer",
);
/** A Claude Code child on the SSH Worker whose Gateway billed its model requests to an API key. */
const gatewayClaudeChild = ChildSession.make({
  id: AgentSessionId.make("gateway-claude-child"),
  parentId: AgentSessionId.make("parent-of-gateway-claude-child"),
  agent: AgentName.make("developer"),
  brain: BrainSpec.make({
    harness: Harness.make("claude"),
    model: ModelId.make("claude-opus-4-7"),
    effort: "high",
  }),
  gatewayCredential: Option.some("api-key"),
});
/**
 * Returns transcript row `sequence` of `attempt`, where `session` reports `tokens` so far at `usd`,
 * split per billing rate as `breakdown`.
 */
export const tokenReport = (
  attempt: AttemptId,
  session: ParentSession | ChildSession,
  tokens: number,
  usd: number | null,
  sequence: number,
  breakdown: Option.Option<TokenBreakdown> = Option.none(),
) =>
  TranscriptEntry.make({
    sequence: TranscriptSequence.make(sequence),
    attemptId: attempt,
    direction: "outbound",
    envelope: AttemptChannel.OutboundEnvelope.make({
      version: AttemptChannel.PROTOCOL_VERSION,
      attemptId: attempt,
      sequence: AttemptChannel.Sequence.make(sequence),
      sentAt: now,
      payload: AttemptChannel.SessionEvent.make({
        event: SessionTokensUpdated.make({
          session,
          totalTokens: TokenCount.make(tokens),
          costUsd: usd === null ? Option.none() : Option.some(UsdAmount.make(usd)),
          breakdown,
        }),
      }),
    }),
    receivedAt: now,
  });
/**
 * Returns the token reports that the usage query returns: each session's reports, including the
 * highest. Codex reports no price, so the OpenAI price table prices its breakdown at $0.10.
 */
const usageReports = [
  ...(
    [
      [attemptId, apiParent, 1_000, 0.5],
      [attemptId, apiParent, 1_500, 0.75],
      [attemptId, claudeChild, 20_000, 1.25],
      [retryAttemptId, planParent, 800, 0.3],
    ] as const
  ).map(([attempt, session, tokens, usd], index) =>
    tokenReport(attempt, session, tokens, usd, 1_000 + index),
  ),
  tokenReport(
    retryAttemptId,
    codexChild,
    5_000,
    null,
    1_004,
    Option.some(
      TokenBreakdown.make({ input: 2500, cachedInput: 100000, cacheWrite: 0, output: 2500 }),
    ),
  ),
  tokenReport(retryAttemptId, gatewayClaudeChild, 3_000, 0.25, 1_005),
];

export interface RecordedApproval {
  readonly runId: RunId;
  readonly event: Event;
  readonly source: ApprovalSource;
}

export const testLayer = (
  approved: Ref.Ref<ReadonlyArray<RecordedApproval>>,
  movedLabels: Ref.Ref<ItemLabelMutation | null>,
  overviewReads: Ref.Ref<number>,
  projectionRevision: Ref.Ref<Option.Option<ProjectionRevision>>,
  runSnapshot: RunSnapshot = snapshot,
  budgets: Layer.Layer<CycleBudgets> = noCycleBudgets,
  commands: Pick<RunEngine["Service"], "retry" | "intervene" | "runAgain"> &
    Partial<Pick<RunEngine["Service"], "cancel" | "admitCiFixes" | "pickOutcome">> = {
    retry: () => Effect.void,
    intervene: () => Effect.void,
    runAgain: () => Effect.die("unused"),
  },
  /** Receives the Attempt of each token-report query, in order. */
  usageQueries: Array<AttemptId> = [],
  /** Token reports a test adds while its Attempts run; the usage query also returns them. */
  laterReports: ReadonlyArray<TranscriptEntry> = [],
  /** Receives each Board move the operator records, in order. */
  recordedMoves: Array<BoardMoveRecord> = [],
  unconfirmedStops: Effect.Effect<ReadonlyArray<UnconfirmedStop>> = Effect.succeed([]),
  triggerCycles: {
    readonly poll?: Effect.Effect<Option.Option<GitHubCycle>>;
    /** The failure reports of the schedule plugin's last cycle. */
    readonly schedule?: Effect.Effect<Option.Option<ReadonlyArray<SourceFailureReport>>>;
    /** The record of the personal identity's GitHub token. */
    readonly token?: GitHubTokenRecord["Service"]["current"];
    /** The failures of other plugins than the bundled ones. */
    readonly failures?: SourceFailures["Service"]["current"];
    /** Whether the core's CI reconcile has reported its failures; by default it has. */
    readonly ci?: Effect.Effect<boolean>;
  } = {},
  workerStatus: Layer.Layer<WorkerStatus> = WorkerStatus.idle,
  upgradeDrain: Effect.Effect<Option.Option<UpgradeDrain>> = Effect.succeedNone,
  /** The CI fix Run of each source Run that the reader reports. */
  ciFixRuns: ReadonlyMap<RunId, CiFixRun> = new Map(),
  capacityWaits: Effect.Effect<ReadonlyArray<CapacityWait>> = Effect.succeed([]),
  /** The label changes that the Loops' `labels` applied, or failed to apply. */
  loopLabelRecords: Layer.Layer<EffectApplications> = noEffectApplications,
  app: Layer.Layer<GitHubApp | GitHubIdentity> = testAppLayer,
  merging: Layer.Layer<GitHubMerges | PullRequestMerges> = noMerging,
  /** The sources' approval notes; by default, the GitHub source's for the GitHub streams. */
  approval?: TriggerSources["Service"]["approval"],
  /** The Items that the board reads besides issues #31 and #32. */
  moreItems: ReadonlyArray<ItemProjection> = [],
) => {
  const acknowledged: Array<AttentionAcknowledgement> = [];
  const readTranscript = (query: TranscriptQuery) =>
    Effect.succeed(
      Match.valueTags(query, {
        TranscriptAllQuery: () => transcript,
        TranscriptSessionsQuery: () => [],
        TranscriptBackgroundQuery: ({ attemptId }) =>
          laterReports.filter((entry) => entry.attemptId === attemptId),
        TranscriptWorkerQuery: ({ attemptId: attempt }) =>
          [...transcript, ...laterReports]
            .filter(
              (entry) =>
                entry.attemptId === attempt &&
                (entry.envelope.payload._tag === "WorkerUnresponsive" ||
                  entry.envelope.payload._tag === "WorkerResponsive"),
            )
            .slice(-1),
        TranscriptUsageQuery: ({ attemptId: attempt }) => {
          usageQueries.push(attempt);
          return [...usageReports, ...laterReports].filter((entry) => entry.attemptId === attempt);
        },
        TranscriptTailQuery: ({ after, limit }) =>
          transcript.filter((entry) => entry.sequence > after).slice(0, limit),
        TranscriptPageQuery: ({ before, limit }) => {
          const candidates = Option.match(before, {
            onNone: () => transcript,
            onSome: (cursor) => transcript.filter((entry) => entry.sequence < cursor),
          });
          return candidates.slice(-limit);
        },
      }),
    );
  const runs = Layer.succeed(RunEngine)({
    awaitingCi: Effect.succeed([]),
    settleCi: () => Effect.void,
    resolveFailure: () => Effect.void,
    pickOutcome: commands.pickOutcome ?? (() => Effect.void),
    intervene: commands.intervene,
    approve: (id, event, source) =>
      Ref.update(approved, (entries) => [...entries, { runId: id, event, source }]),
    cancel: commands.cancel ?? (() => Effect.void),
    discardLeftovers: () => Effect.die("unused"),
    inspect: () => Effect.succeed(runSnapshot),
    reconcile: Effect.void,
    admitCiFixes: commands.admitCiFixes ?? Effect.succeed([]),
    drain: Effect.void,
    waitForUpgrade: () => Effect.void,
    cancelUpgrade: Effect.void,
    upgradeDrain,
    capacityWaits,
    retry: commands.retry,
    revoke: () => Effect.succeed([]),
    runAgain: commands.runAgain,
    submit: () => Effect.die("unused"),
    transcript: readTranscript,
  });
  const reader = Layer.succeed(RunReader)({
    issueOrigin: () => Effect.succeedNone,
    runForEvent: () => Effect.die("unused"),
    ciFixRuns: () => Effect.succeed(ciFixRuns),
    latestPoolRateLimits: Effect.sync(() => [
      ...new Map(
        laterReports.flatMap(({ envelope }) => {
          const payload = envelope.payload;
          return payload._tag === "SessionEvent" && payload.event._tag === "PoolRateLimitsUpdated"
            ? [[payload.event.pool, payload.event] as const]
            : [];
        }),
      ).values(),
    ]),
    inspect: () => Effect.succeed(runSnapshot),
    summary: () => Effect.succeed(summarizeRun(runSnapshot)),
    evidence: () => Effect.die("unused"),
    list: () =>
      Ref.updateAndGet(overviewReads, (reads) => reads + 1).pipe(
        Effect.andThen(Effect.yieldNow),
        Effect.as([summarizeRun(runSnapshot)]),
      ),
    closed: () => Effect.succeed([]),
    closedSince: () => Effect.die("unused"),
    board: () => Effect.succeed(boardHistory([summarizeRun(runSnapshot)])),
    forItems: () => Effect.succeed([summarizeRun(runSnapshot)]),
    events: (runIds) =>
      Effect.succeed(
        runIds.includes(runSnapshot.run.id)
          ? [RunEvent.make({ runId: runSnapshot.run.id, event: runSnapshot.event })]
          : [],
      ),
    revision: Ref.get(projectionRevision),
    transcript: readTranscript,
    attemptsByWorker: Effect.succeed([
      WorkerAttempts.make({ worker: WorkerName.make("local"), attempts: 3, running: 1 }),
    ]),
    sightings: () => Effect.succeed([]),
  });
  const controls = Layer.succeed(LoopControl)({
    awaitUnpaused: () => Effect.die("unused"),
    isPaused: () => Effect.succeed(true),
    pause: (loop) => Effect.succeed(LoopRuntimeState.make({ loop, paused: true })),
    states: Effect.succeed([LoopRuntimeState.make({ loop: loopName, paused: true })]),
    unpause: (loop) => Effect.succeed(LoopRuntimeState.make({ loop, paused: false })),
  });
  const itemReader = Layer.succeed(ItemProjectionReader)({
    target: (id) => Effect.succeed({ kind: "item", id }),
    unsettled: () => Effect.die("the operator reads no unsettled items"),
    get: (key) => Effect.succeed(key === alertKey ? Option.some(alertProjection) : Option.none()),
    list: () =>
      Effect.succeed([
        ItemProjection.make({
          itemKey,
          repository: Option.some(repository),
          source: PluginName.make("github"),
          stream: StreamName.make("github.issue"),
          ordinal: GitHubItemNumber.make(31),
          contentHash: ItemContentHash.make("issue-31"),
          payload: {
            number: 31,
            title: "Board lanes",
            body: "Build the Board.",
            url: "https://github.com/basaltbytes/usine/issues/31",
            state: "OPEN",
            stateReason: null,
            createdAt: "2026-08-31T10:00:00Z",
            updatedAt: "2026-08-31T12:00:00Z",
            closedAt: null,
            author: { login: "PhilDL" },
            issueType: null,
            milestone: null,
            labels: {
              totalCount: 3,
              nodes: [{ name: "ready" }, { name: "bug" }, { name: "documentation" }],
            },
            assignees: { totalCount: 0, nodes: [] },
            comments: { totalCount: 0, nodes: [] },
            closedByPullRequestsReferences: { totalCount: 0, nodes: [] },
          },
        }),
        ItemProjection.make({
          itemKey: ItemKey.make("github:basaltbytes/usine:32"),
          repository: Option.some(repository),
          source: PluginName.make("github"),
          stream: StreamName.make("github.issue"),
          ordinal: GitHubItemNumber.make(32),
          contentHash: ItemContentHash.make("malformed-issue-32"),
          payload: { number: 32 },
        }),
        ...moreItems,
      ]),
  });
  const repositoryLabelReader = Layer.succeed(RepositoryLabelProjectionReader)({
    get: () =>
      Schema.decodeEffect(RepositoryLabelProjection)({
        repository,
        labels: ["ready", "ready-for-review", "bug", "documentation"].map((name) => ({
          name,
          color: null,
          description: null,
        })),
      }).pipe(
        Effect.asSome,
        Effect.mapError((cause) =>
          EnginePersistenceError.make({ operation: "read repository label fixture", cause }),
        ),
      ),
  });
  const github = Layer.succeed(GitHubItemWriter)({
    updateLabels: (_repository, _item, mutation) =>
      Ref.set(movedLabels, mutation).pipe(Effect.as(mutation.add)),
  });
  const refreshing = refreshingSourcesLayer(() =>
    Ref.get(movedLabels).pipe(
      Effect.flatMap((mutation) =>
        mutation === null
          ? Effect.die("A rejected Board destination must not fetch GitHub")
          : Effect.void,
      ),
    ),
  );
  const sources = Layer.effect(
    TriggerSources,
    Effect.map(TriggerSources, (service) =>
      TriggerSources.of({
        ...service,
        approval: approval ?? service.approval,
        describe: (source, stream, key, payload) =>
          source === alertSource
            ? Option.some(
                ItemRef.make({ source, stream, key, label: "Disk alert", url: Option.none() }),
              )
            : service.describe(source, stream, key, payload),
      }),
    ),
  ).pipe(Layer.provide(refreshing));
  const cycles = {
    failures: triggerCycles.failures,
    token: triggerCycles.token,
    poll:
      triggerCycles.poll ??
      Effect.succeedSome(
        pollCycle({
          failures: [
            pollFailed({
              repository,
              errorTag: "GitHubApiError",
              message: "GitHub was unavailable",
            }),
          ],
          preflightFindings: [
            labelNotCreated({
              repository,
              label: GitHubLabelName.make("ready-for-review"),
              errorTag: "GitHubApiError",
              message: "GitHub returned HTTP status 500",
            }),
          ],
        }),
      ),
    schedule: triggerCycles.schedule ?? Effect.succeedSome([]),
    ci: triggerCycles.ci,
  };
  const reports = Layer.merge(sourceReportsLayer(cycles), cycleFailuresLayer(cycles));
  // The shipped source plugins, none of them attached, and the core's CI reconcile, which the
  // overview waits for before it prunes dismissals. The `tools` plugin declares no stream, so it
  // runs no source and never reports: the overview must not wait for it.
  const registry = Layer.succeed(PluginRegistry)({
    plugins: [...shippedPlugins, testPlugin("tools", { streams: [] })],
    get: () => Option.none(),
  });
  const ciReconciler = Layer.succeed(CiReconciler)({
    reconcile: () => Effect.void,
    run: Effect.never,
  });
  const history = Layer.succeed(GitHubItemHistory)({
    writerChanges: () => Effect.die("unused"),
  });
  const boardMoves = Layer.succeed(BoardMoves)({
    record: (move) => Effect.sync(() => recordedMoves.push(move)),
    onItem: () => Effect.die("unused"),
  });
  const dependencies = Layer.mergeAll(
    app,
    Layer.succeed(AttentionAcknowledgements)({
      list: Effect.sync(() => [...acknowledged]),
      prune: (current) =>
        Effect.gen(function* () {
          const retained = acknowledged.filter((entry) =>
            current.some(({ id, revision }) => entry.id === id && entry.revision === revision),
          );
          if (retained.length === acknowledged.length) return;
          acknowledged.splice(0, acknowledged.length, ...retained);
          yield* Ref.update(
            projectionRevision,
            Option.map((value) => ProjectionRevision.make(value + 1)),
          );
        }),
      dismiss: (acknowledgement) =>
        Effect.sync(() => {
          acknowledged.push(acknowledgement);
        }).pipe(
          Effect.andThen(
            Ref.update(
              projectionRevision,
              Option.map((value) => ProjectionRevision.make(value + 1)),
            ),
          ),
        ),
      undo: (key) =>
        Effect.sync(() => {
          const index = acknowledged.findIndex(
            (entry) => entry.id === key.id && entry.revision === key.revision,
          );
          if (index >= 0) acknowledged.splice(index, 1);
        }).pipe(
          Effect.andThen(
            Ref.update(
              projectionRevision,
              Option.map((value) => ProjectionRevision.make(value + 1)),
            ),
          ),
        ),
    }),
    budgets,
    loopLabelRecords,
    runs,
    noStepOutputs,
    reader,
    controls,
    github,
    history,
    boardMoves,
    itemReader,
    repositoryLabelReader,
    sources,
    reports,
    registry,
    ciReconciler,
    celWithStreams,
    workerStatus,
    Layer.succeed(UnconfirmedStops)({ list: unconfirmedStops }),
    idleCiMonitor,
    Layer.succeed(EffectRunner)({
      apply: () => Effect.die("unused"),
      green: () => Effect.die("unused"),
      schedule: Effect.die("unused"),
      revert: () => Effect.die("unused"),
      retry: () => Effect.void,
    }),
    merging,
  );
  return Operator.layer.pipe(
    Layer.provide(memoryWalkthroughReviewStoreLayer),
    Layer.provide(configurationLayer),
    Layer.provide(dependencies),
    Layer.provideMerge(memoryLoopSubscriptions),
    Layer.provideMerge(Layer.succeed(BillingPools)(catalog.pools)),
  );
};

// Loops in two Projects: `deploy` and `triage` are unique short names, and `review` is ambiguous.
export const projectLoopsInstance = Effect.gen(function* () {
  const fixtureInstance = yield* instance;
  const config = yield* Schema.decodeEffect(UsineConfig)({
    version: 2,
    repos: [{ name: repository }, { name: "acme/hidden" }],
    projects: [
      { id: "alpha", name: "Alpha", repositories: [repository] },
      { id: "beta", name: "Beta", repositories: ["acme/hidden"] },
    ],
  });
  return LoadedInstance.make({
    ...fixtureInstance,
    config,
    loops: ["alpha/review", "alpha/deploy", "beta/review", "beta/triage"].map((name) =>
      LoopFile.make({ ...loop, name: LoopName.make(name) }),
    ),
  });
});

export const alphaOperator = RoleBinding.make({
  name: "alpha-operator",
  member: GitHubUserId.make(1),
  role: "operator",
  scope: ProjectScope.make({ project: ProjectId.make("alpha") }),
}).permissions;
