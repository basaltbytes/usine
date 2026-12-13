import { ChangeBus, changeBusLayer } from "@usine/core/changes";
import { EffectRunner } from "@usine/engine/effects";
import { byId, known, withoutCan } from "./support/can.ts";
import { noStepOutputs } from "./support/step-outputs.ts";
import { memoryWalkthroughReviewStoreLayer } from "../src/walkthrough-review/memory.ts";
import { noEffectApplications } from "./support/loop-labels.ts";
import { Context, FileSystem } from "effect";
import { SqlClient } from "effect/sql";
import { InstanceDirectory } from "@usine/core/instance";
import { localSqliteLayer } from "@usine/engine/local-sqlite";
import { sqliteTempDirectory } from "../../../tooling/test/sqlite.mts";
import { EffectApplications } from "@usine/engine/effects";
import { catalog } from "@usine/agents/harness";
import { BillingPool, BillingPools } from "@usine/core/agent/pool";
import { idleCiMonitor } from "./support/ci.ts";
import { jsonKey } from "@usine/core/json-key";
import { CiHandoff } from "@usine/core/ci";
import { EnginePersistenceError } from "@usine/engine/engine";
import { boardHistory } from "./support/run-reader.ts";
import { summarizeRun } from "@usine/engine/run-reader";
import {
  type AccessScope,
  InstanceScope,
  PermissionGrant,
  RequestPermissions,
  RoleBinding,
  ProjectScope,
  GitHubUserId,
  administratorPermissions,
} from "@usine/core/access";
import { callCeiling, OperationName, type WritePermission } from "@usine/core/permission-request";
import { StreamName, PluginName } from "@usine/core/plugin";
import { ProjectId } from "@usine/core/project";
import { ReleaseVersion } from "@usine/core/upgrade";
import { CapacityWait, UpgradeDrain, UpgradeWait } from "@usine/engine/engine";
import { testAppLayer, withAppIdentity } from "./support/github-app.ts";
import { GitHubIdentity, PersonalWriter } from "@usine/github/identity";
import { pollingTestLayer } from "./support/polling.ts";
import { NodeCrypto, NodeServices } from "@effect/platform-node";
import {
  AppSlug,
  GitHubApp,
  Installation,
  InstallationId,
  InstallationToken,
  InstallationWide,
} from "@usine/github/github-app";
import { CheckRunName } from "@usine/core/check-run";
import { GitHubPolling } from "@usine/github/polling";
import { HttpClient, HttpClientResponse } from "effect/http";
import { configurationLayer } from "./support/configuration.ts";
import { fixedInstance, fixedInstanceLayer } from "./support/current-instance.ts";
import { CurrentInstance } from "../src/current-instance/current-instance.ts";
import {
  AttentionAcknowledgements,
  type AttentionAcknowledgement,
  AttentionKey,
  AttentionRevision,
} from "@usine/engine/attention";
import { attentionKey, partitionNeeds } from "../src/operator/attention.ts";
import { CycleGeneration } from "@usine/core/cycle-budget";
import { assert, describe, it } from "@effect/vitest";
import {
  CycleBudgetAsk,
  CycleBudgetAskId,
  CycleCount,
  CycleLimit,
  LoopCycleCount,
} from "@usine/core/cycle-budget";
import { type BoardMoveRecord, BoardMoves } from "@usine/engine/board-moves";
import { CycleBudgets } from "@usine/engine/cycle-budget";
import { Harness, BrainSpec, ModelId } from "@usine/core/agent/brain";
import { AgentName, Agent, AgentPersona } from "@usine/core/agent";
import {
  AttemptId,
  Attempt,
  AttemptNumber,
  AttemptContext,
  AttemptTask,
  CapacityGroup,
} from "@usine/core/attempt";
import { DedupKey, EventId, Event } from "@usine/core/event";
import {
  ItemKey,
  ItemRef,
  sourceItemKey,
  PullRequestNumber as CoreItemNumber,
} from "@usine/core/item";
import { GitHubItemNumber } from "@usine/github/item";
import { CommitSha, RepositoryName, RepositoryRevision } from "@usine/core/repository";
import { RunId, Run } from "@usine/core/run";
import { ApprovalSource, RunApproval } from "@usine/core/run/approval";
import { StepName, Step } from "@usine/core/step";
import { StepResult } from "@usine/core/step/result";
import {
  SshDestination,
  WorkerCredentialHolder,
  WorkerName,
  WriterAccount,
  WriterAccountId,
} from "@usine/core/worker";
import { AgentFile } from "@usine/config/agent";
import { GitHubLabelName } from "@usine/core/label";
import { Trigger } from "@usine/config/stream";
import { LoadedInstance } from "@usine/config/instance";
import { LoopFile, PromptTemplate } from "@usine/config/loop";
import { LoopName, OutcomeName } from "@usine/core/loop";
import { LocalWorker, Settings, UsineConfig } from "@usine/config/factory";
import { ActingMember, OperatorLogin, type OperatorActor } from "@usine/core/operator";
import {
  AgentSessionId,
  AnswerWaiting,
  BackgroundWork,
  BackgroundWorkUpdated,
  SessionFinished,
  ChildSession,
  ParentSession,
  PoolLogin,
  PoolRateLimitsUpdated,
  RateLimitsSnapshot,
  RateLimitWindow,
  SessionTokensUpdated,
  TextOutput,
  TokenBreakdown,
  TokenCount,
  ToolStarted,
  UsdAmount,
} from "@usine/core/agent/session";
import { StartedByEvent, StartedByInfraRetry } from "@usine/core/attempt/start";
import * as AttemptChannel from "@usine/core/attempt/channel";
import {
  AgentFailure,
  DefectFailure,
  GitHubPushFailure,
  InfraFailure,
  ProviderCapacityFailure,
  QuestionFailure,
} from "@usine/core/attempt/failure";
import { AttemptCanceled, AttemptFailed } from "@usine/core/attempt/outcome";
import * as RunState from "@usine/core/run/state";
import {
  Claimed,
  RetryRequest,
  RunAgainRequest,
  RunEngine,
  UnconfirmedStop,
  UnconfirmedStops,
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
import { noMergeRecords, noMerging } from "./support/merges.ts";
import { Source } from "@usine/expression/expression-engine";
import {
  DateTime,
  Deferred,
  Effect,
  Exit,
  Layer,
  Logger,
  Match,
  Option,
  Redacted,
  Ref,
  Schema,
  Tracer,
} from "effect";
import { TestClock } from "effect/testing";
import { BoardLaneId, BoardMove, boardTaskRuns } from "@usine/api/board";
import {
  ColdTranscriptRequest,
  EarlierTranscriptRequest,
  TailTranscriptRequest,
} from "@usine/api/transcript";
import {
  AttemptSummaryView,
  FailureView,
  LocalWorkerAccess,
  RunSummaryView,
  SshWorkerAccess,
} from "@usine/api/run";
import {
  GitHubAccessCheckFailedNeed,
  LabelChangeFailureView,
  type NeedView,
  OutcomePickView,
} from "@usine/api/needs";
import {
  type AccessProblem,
  AccessReport,
  AppInstallationSuspended,
  AppNotInstalled,
  AppOwnedByOtherAccount,
} from "@usine/github/diagnosis";
import { GitHubAccess } from "../src/github-access/github-access.ts";
import { accessProblemView } from "../src/github-access/explanation.ts";
import { accessProblemEntry } from "../src/operator/github-access/projection.ts";
import {
  accessReport,
  fixedGitHubAccess,
  ownedByOtherAccount,
  personalApp,
  suspended,
} from "./support/github-access.ts";
import {
  BackendUnavailableError,
  isWriteOperation,
  Operator,
  OperatorObservation,
  type WriteInputs,
  type WriteOperation,
  type CallResolution,
} from "../src/operator/operator.ts";
import { GitHubAccessView } from "@usine/api/github";
import { PullRequestMerge } from "@usine/api/task";
import { writeDeclarations } from "../src/operator/operations/declarations.ts";
import { decodeWriteRequest, type RawWriteRequest } from "../src/operator/operations/requests.ts";
import { jsonBytes, PAGE_BYTES } from "../src/operator/page.ts";
import type { RunTextPageView, RunTranscriptPageView } from "@usine/api/run";
import { type FactoryOverview, ReadyOverview } from "@usine/api/overview";
import {
  ApprovalView,
  EditAndRetry,
  SessionIntervention,
  UnconfirmedStopView,
} from "@usine/api/run";
import {
  type GitHubCycle,
  type GitHubLabelFinding,
  type GitHubPollFailure,
} from "./support/github-failures.ts";

/** Returns `cycle`, the failures of a poll cycle of the GitHub plugin. */
const pollCycle = (cycle: GitHubCycle): GitHubCycle => cycle;
/** Returns `failure`, a repository's poll failure that the GitHub plugin reports. */
const pollFailed = (failure: GitHubPollFailure): GitHubPollFailure => failure;
/** Returns `finding`, a label that the GitHub plugin reports it couldn't create. */
const labelNotCreated = (finding: GitHubLabelFinding): GitHubLabelFinding => finding;
import { TestPolling } from "./support/polling.ts";
import { type GitHubTokenRecord, TokenUnavailability } from "../src/github-client/token.ts";
import { CiReconciler } from "../src/ci/reconciler.ts";
import { PluginRegistry } from "../src/plugins/registry.ts";
import { shippedPlugins } from "./support/shipped-plugins.ts";
import { SourceFailureReport } from "@usine/plugin/host";
import { pluginFailures } from "../src/plugins/host/host.ts";
import { SourceFailures } from "../src/plugins/source/failures.ts";
import { testPlugin, unreachableMessage } from "./plugins/support.ts";
import {
  cycleFailuresLayer,
  refreshingSourcesLayer,
  sourceReportsLayer,
} from "./support/sources.ts";
import { declaredWorkers, failureView, runDuration, runView } from "../src/operator/projection.ts";
import { personalOverview, personalRuns, runStateCan, type Viewer } from "../src/operator/can.ts";
import { Message, MessageCode, MessageTemplate } from "@usine/core/message";
import { type ProvisioningPause, WorkerStatus } from "../src/worker-status.ts";
import { noCycleBudgets } from "./support/polling.ts";
import { LoopSubscriptions } from "@usine/engine/loop-subscriptions";
import { memoryLoopSubscriptions } from "./support/intake.ts";
import type { SubscribedLoop } from "@usine/plugin/source";
import { TriggerSources } from "../src/plugins/supervisor.ts";
import { celWithStreams } from "./support/streams.ts";
import { issueStream, pullRequestStream } from "./support/streams.ts";

const now = DateTime.makeUnsafe("2026-08-31T12:00:00.000Z");
const runId = RunId.make("run-operator-test");
const attemptId = AttemptId.make("attempt-operator-test");
const loopName = LoopName.make("review-issue");

/** The report of a tick of `loopName` that failed in `target`, as the schedule plugin reports it. */
const scheduleTickFailed = (target: RepositoryName, scheduledAt: DateTime.Utc) =>
  SourceFailureReport.make({
    key: `tick:${loopName}:${target}`,
    code: MessageCode.make("schedule.tick_failed"),
    data: {
      loop: loopName,
      repository: target,
      scheduledAt: DateTime.formatIso(scheduledAt),
      errorTag: "GitHubApiError",
      message: "GitHub was unavailable",
    },
    severity: "error",
    repository: Option.some(target),
    loop: Option.some(loopName),
    repairs: [],
    cause: Option.none(),
  });
const repository = RepositoryName.make("basaltbytes/usine");
const itemKey = ItemKey.make("github:basaltbytes/usine:31");
const alertSource = PluginName.make("alerts");
const alertKey = sourceItemKey(alertSource, ["storage"]);
const alertProjection = ItemProjection.make({
  itemKey: alertKey,
  repository: Option.none(),
  source: alertSource,
  stream: StreamName.make("alerts.disk"),
  ordinal: 1,
  contentHash: ItemContentHash.make("disk"),
  payload: { title: "Storage full" },
});
const brain = BrainSpec.make({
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
const agentFile = AgentFile.make({
  name: AgentName.make("developer"),
  harness: brain.harness,
  model: brain.model,
  effort: brain.effort,
  persona: AgentPersona.make("Review the issue."),
});
const loop = LoopFile.make({
  name: loopName,
  trigger: Trigger.make({ on: issueStream.name, if: Source.make("true") }),
  selector: Option.none(),
  approval: "required",
  step: StepName.make("run"),
  agent: agentFile.name,
  body: PromptTemplate.make("Review it."),
});
const instance = Effect.gen(function* () {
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
const fixtureCurrentInstance = Layer.unwrap(Effect.map(instance, fixedInstanceLayer));
/** A current instance that reads `current`, so that a test can replace it as a reload does. */
const settableInstanceLayer = (current: Ref.Ref<LoadedInstance>) =>
  Layer.effect(
    CurrentInstance,
    Effect.map(Ref.get(current), (initial) => ({
      ...fixedInstance(initial),
      get: Ref.get(current),
    })),
  );

const snapshot = RunSnapshot.make({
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

const parent = ParentSession.make({
  id: AgentSessionId.make("parent-session"),
  agent: agentFile.name,
  brain,
});
const child = ChildSession.make({
  id: AgentSessionId.make("child-session"),
  parentId: parent.id,
  agent: AgentName.make("researcher"),
  brain,
});
const transcript = [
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

const retryAttemptId = AttemptId.make("running-retry");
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
const codexChild = sessionOf("codex-child", Harness.make("codex"), "gpt-5.6-sol", "reviewer");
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
const tokenReport = (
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

interface RecordedApproval {
  readonly runId: RunId;
  readonly event: Event;
  readonly source: ApprovalSource;
}

const testLayer = (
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

describe("Operator", () => {
  it.effect(
    "asks for attention for each Loop that names a check run while checks: write is withheld",
    () =>
      Effect.gen(function* () {
        const fixtureInstance = yield* instance;
        const walkthrough = LoopFile.make({
          ...loop,
          name: LoopName.make("walkthrough"),
          trigger: Trigger.make({ on: pullRequestStream.name, if: Source.make("true") }),
          check: Option.some(CheckRunName.make("usine/walkthrough")),
        });
        const loaded = LoadedInstance.make({ ...fixtureInstance, loops: [loop, walkthrough] });
        const app = yield* GitHubApp.pipe(Effect.provide(testAppLayer));
        const installation = (checks: "granted" | "withheld") =>
          withAppIdentity(
            Layer.succeed(GitHubApp)({
              ...app,
              installation: Effect.succeed(
                Installation.make({
                  id: InstallationId.make(1),
                  accountLogin: "acme",
                  appSlug: AppSlug.make("usine-test"),
                  workflows: "granted",
                  statuses: "granted",
                  checks,
                }),
              ),
            }),
          );
        const withheldNeeds = (checks: "granted" | "withheld") =>
          Effect.gen(function* () {
            const approved = yield* Ref.make<ReadonlyArray<RecordedApproval>>([]);
            const moved = yield* Ref.make<ItemLabelMutation | null>(null);
            const reads = yield* Ref.make(0);
            const revision = yield* Ref.make(Option.some(ProjectionRevision.make(1)));
            return yield* Effect.gen(function* () {
              const operator = yield* Operator;
              return (yield* operator.overview).needsYou.filter(
                (need) => need._tag === "CheckRunsWithheldNeed",
              );
            }).pipe(
              Effect.provide(
                testLayer(
                  approved,
                  moved,
                  reads,
                  revision,
                  undefined,
                  undefined,
                  undefined,
                  undefined,
                  undefined,
                  undefined,
                  undefined,
                  undefined,
                  undefined,
                  undefined,
                  undefined,
                  undefined,
                  undefined,
                  installation(checks),
                ).pipe(Layer.provide(fixedInstanceLayer(loaded))),
              ),
            );
          });

        const withheld = yield* withheldNeeds("withheld");
        assert.deepStrictEqual(
          withheld.map((need) =>
            need._tag === "CheckRunsWithheldNeed"
              ? [need.loop, need.check, need.reason, need.login]
              : need._tag,
          ),
          [["walkthrough", "usine/walkthrough", "withheld", "usine-test[bot]"]],
        );
        const granted = yield* withheldNeeds("granted");
        assert.deepStrictEqual(granted, []);
      }),
  );

  it.effect(
    "names the operator's token and the Run's access in a Run's detail with a personal identity only",
    () =>
      Effect.gen(function* () {
        const app = yield* GitHubApp.pipe(Effect.provide(testAppLayer));
        const personal = Layer.merge(
          Layer.succeed(GitHubApp)(app),
          Layer.mock(GitHubIdentity)({
            kind: "personal",
            writer: Effect.succeed(
              PersonalWriter.make({
                account: WriterAccount.make({
                  login: OperatorLogin.make("octocat"),
                  id: WriterAccountId.make(583231),
                }),
                source: "gh",
              }),
            ),
          }),
        );
        const readOnly = RunSnapshot.make({ ...snapshot, permissions: "read" });
        const detailWith = (identity: Layer.Layer<GitHubApp | GitHubIdentity>) =>
          Effect.gen(function* () {
            const approved = yield* Ref.make<ReadonlyArray<RecordedApproval>>([]);
            const moved = yield* Ref.make<ItemLabelMutation | null>(null);
            const reads = yield* Ref.make(0);
            const revision = yield* Ref.make(Option.some(ProjectionRevision.make(1)));
            return yield* Operator.use((operator) => operator.detail(runId)).pipe(
              Effect.provide(
                testLayer(
                  approved,
                  moved,
                  reads,
                  revision,
                  readOnly,
                  undefined,
                  undefined,
                  undefined,
                  undefined,
                  undefined,
                  undefined,
                  undefined,
                  undefined,
                  undefined,
                  undefined,
                  undefined,
                  undefined,
                  identity,
                ).pipe(Layer.provide(fixtureCurrentInstance)),
              ),
            );
          });
        const withApp = yield* detailWith(testAppLayer);
        assert.isNull(withApp.personalToken);
        const withPersonal = yield* detailWith(personal);
        assert.deepStrictEqual(
          withPersonal.personalToken === null
            ? null
            : {
                login: withPersonal.personalToken.login,
                permissions: withPersonal.personalToken.permissions,
              },
          { login: "octocat", permissions: "read" },
        );
      }),
  );

  it.effect(
    "refreshes pool warnings on a cached overview, supports dismissal and undo, and clears at reset",
    () =>
      Effect.gen(function* () {
        yield* now.pipe(DateTime.toEpochMillis, TestClock.setTime);
        const approved = yield* Ref.make<ReadonlyArray<RecordedApproval>>([]);
        const moved = yield* Ref.make<ItemLabelMutation | null>(null);
        const reads = yield* Ref.make(0);
        const revision = yield* Ref.make(Option.some(ProjectionRevision.make(1)));
        const reports: Array<TranscriptEntry> = [];
        const resetsAt = DateTime.add(now, { hours: 1 });
        const append = (usedPercent: number, resetTime = resetsAt) =>
          reports.push(
            TranscriptEntry.make({
              sequence: TranscriptSequence.make(3000 + reports.length),
              attemptId,
              direction: "outbound",
              receivedAt: now,
              envelope: AttemptChannel.OutboundEnvelope.make({
                version: AttemptChannel.PROTOCOL_VERSION,
                attemptId,
                sequence: AttemptChannel.Sequence.make(3000 + reports.length),
                sentAt: now,
                payload: AttemptChannel.SessionEvent.make({
                  event: PoolRateLimitsUpdated.make({
                    session: parent,
                    pool: BillingPool.make("chatgptPlan"),
                    login: Option.some(PoolLogin.make("operator@example.com")),
                    rateLimits: RateLimitsSnapshot.make({
                      limitId: Option.none(),
                      limitName: Option.none(),
                      secondary: Option.none(),
                      primary: Option.some(
                        RateLimitWindow.make({
                          usedPercent,
                          resetsAt: Option.some(resetTime),
                          windowDurationMinutes: Option.some(300),
                        }),
                      ),
                    }),
                  }),
                }),
              }),
            }),
          );
        yield* Effect.gen(function* () {
          const operator = yield* Operator;

          const needs = Effect.map(operator.overview, (view) =>
            view.needsYou.filter((need) => need._tag === "PoolLimitNeed"),
          );
          const attentionNeeds = yield* needs;
          assert.deepStrictEqual(attentionNeeds, []);
          append(80);
          const [need] = yield* needs;
          assert(need !== undefined);
          assert.strictEqual(need.pool, "chatgptPlan");
          assert.strictEqual(need.label, "ChatGPT plan");
          assert.strictEqual(Option.getOrNull(need.login), "operator@example.com");
          assert.strictEqual(need.usedPercent, 80);
          assert.deepStrictEqual(need.resetsAt, resetsAt);
          const readsState = yield* Ref.get(reads);
          assert.strictEqual(readsState, 1, "rate windows refresh without a board revision");

          yield* operator.dismissNeed(attentionKey(need));
          const currentAttentionNeeds = yield* needs;
          assert.deepStrictEqual(currentAttentionNeeds, []);

          const decodedValue3 = yield* operator.overview;
          assert(decodedValue3.dismissedNeeds.some((entry) => entry.id === need.id));
          for (let usedPercent = 81; usedPercent < 90; usedPercent++) {
            append(usedPercent);

            const view = yield* operator.overview;
            assert.deepStrictEqual(
              view.needsYou.filter((entry) => entry._tag === "PoolLimitNeed"),
              [],
            );
            const dismissed = view.dismissedNeeds.find((entry) => entry.id === need.id);
            assert(dismissed?._tag === "PoolLimitNeed");
            assert.strictEqual(dismissed.usedPercent, usedPercent);
          }
          yield* operator.undoDismissNeed(attentionKey(need));
          const nextAttentionNeeds = yield* needs;
          assert.deepStrictEqual(
            nextAttentionNeeds.map(({ id, usedPercent, notice }) => [
              id,
              usedPercent,
              notice.title,
            ]),
            [[need.id, 89, "ChatGPT plan: rate window at 89%"]],
          );

          yield* operator.dismissNeed(attentionKey(need));
          append(90);
          const [higherBand] = yield* needs;
          assert(higherBand !== undefined);
          assert.strictEqual(higherBand.usedPercent, 90);

          yield* operator.dismissNeed(attentionKey(higherBand));
          const updatedAttentionNeeds = yield* needs;
          assert.deepStrictEqual(updatedAttentionNeeds, []);
          const nextReset = DateTime.add(resetsAt, { hours: 1 });
          append(90, nextReset);
          const [nextWindow] = yield* needs;
          assert(nextWindow !== undefined);
          assert.deepStrictEqual(nextWindow.resetsAt, nextReset);

          yield* operator.dismissNeed(attentionKey(nextWindow));
          const latestAttentionNeeds = yield* needs;
          assert.deepStrictEqual(latestAttentionNeeds, []);
          append(20);
          const secondAttentionNeeds = yield* needs;
          assert.deepStrictEqual(secondAttentionNeeds, []);
          const decodedValue4 = yield* operator.overview;
          assert(!decodedValue4.dismissedNeeds.some((entry) => entry.id === need.id));
          append(80);
          const thirdAttentionNeeds = yield* needs;
          assert.deepStrictEqual(
            thirdAttentionNeeds,
            [need],
            "a cleared warning needs a new dismissal",
          );
          yield* TestClock.adjust("1 hour");
          const fourthAttentionNeeds = yield* needs;
          assert.deepStrictEqual(
            fourthAttentionNeeds,
            [],
            "the reset clears the warning with no new event",
          );
          yield* TestClock.adjust("1 second");
          const fifthAttentionNeeds = yield* needs;
          assert.deepStrictEqual(fifthAttentionNeeds, []);
        }).pipe(
          Effect.provide(
            testLayer(
              approved,
              moved,
              reads,
              revision,
              snapshot,
              noCycleBudgets,
              undefined,
              [],
              reports,
            ).pipe(Layer.provide(fixtureCurrentInstance)),
          ),
        );
      }),
  );

  it.effect(
    "refreshes quota waits on cached boards and run details, including after dismissal",
    () =>
      Effect.gen(function* () {
        const approved = yield* Ref.make<ReadonlyArray<RecordedApproval>>([]);
        const moved = yield* Ref.make<ItemLabelMutation | null>(null);
        const reads = yield* Ref.make(0);
        const revision = yield* Ref.make(Option.some(ProjectionRevision.make(1)));
        const pauses = yield* Ref.make<ReadonlyArray<ProvisioningPause>>([]);
        const current = RunSnapshot.make({
          ...snapshot,
          run: Run.make({ ...snapshot.run, state: RunState.Running.make() }),
        });
        const worker = current.attempts[0]?.worker;
        assert(worker !== undefined);
        const refusal: ProvisioningPause = {
          worker,
          reason: "quota",
          message: "shared core limit exceeded",
          quota: Option.some("shared core limit exceeded"),
          waitingRuns: [current.run.id],
          failures: 1,
          failedAt: now,
          retryAt: DateTime.addDuration(now, "30 seconds"),
          blocked: true,
        };
        const status = WorkerStatus.idle;
        const quotaStatus = Layer.effect(
          WorkerStatus,
          Effect.gen(function* () {
            return { ...(yield* WorkerStatus), provisioning: Ref.get(pauses) };
          }),
        ).pipe(Layer.provide(status));
        yield* Effect.gen(function* () {
          const operator = yield* Operator;

          const boardWaits = Effect.map(operator.overview, (view) =>
            view.projects.flatMap(({ board }) =>
              board.lanes.flatMap(({ items }) =>
                items.flatMap((task) =>
                  boardTaskRuns(task)
                    .filter(({ id }) => id === current.run.id)
                    .map(({ machineWait }) => machineWait),
                ),
              ),
            ),
          );

          assert((yield* boardWaits).every((wait) => wait === null));
          yield* Ref.set(pauses, [refusal]);
          const waiting = yield* boardWaits;
          assert.isAbove(waiting.length, 0);
          assert(
            waiting.every((wait) => wait?.worker === worker && wait.message === refusal.message),
          );

          const decodedValue6 = yield* operator.detail(current.run.id);
          assert.strictEqual(decodedValue6.run.machineWait?.message, refusal.message);

          const task = yield* operator.task(repository, GitHubItemNumber.make(31));
          assert.strictEqual(
            task.runs.find(({ id }) => id === current.run.id)?.machineWait?.message,
            refusal.message,
          );

          const decodedValue7 = yield* operator.overview;
          const need = decodedValue7.needsYou.find((need) => need._tag === "WorkerQuotaNeed");
          assert(need !== undefined);

          yield* operator.dismissNeed(attentionKey(need));
          const decodedValue8 = yield* operator.overview;
          assert(!decodedValue8.needsYou.some((entry) => entry._tag === "WorkerQuotaNeed"));

          const decodedValue9 = yield* operator.detail(current.run.id);
          assert.strictEqual(decodedValue9.run.machineWait?.message, refusal.message);
          yield* Ref.set(pauses, [{ ...refusal, waitingRuns: [] }]);

          assert(
            (yield* boardWaits).every((wait) => wait === null),
            "an assigned machine clears only its run wait",
          );

          const decodedValue11 = yield* operator.detail(current.run.id);
          assert.strictEqual(decodedValue11.run.machineWait, null);

          const decodedValue12 = yield* operator.overview;
          assert(decodedValue12.dismissedNeeds.some((entry) => entry._tag === "WorkerQuotaNeed"));
          yield* Ref.set(pauses, []);

          const recovered = yield* operator.overview;
          assert(
            ![...recovered.needsYou, ...recovered.dismissedNeeds].some(
              (entry) => entry._tag === "WorkerQuotaNeed",
            ),
          );
        }).pipe(
          Effect.provide(
            testLayer(
              approved,
              moved,
              reads,
              revision,
              current,
              noCycleBudgets,
              undefined,
              [],
              [],
              [],
              undefined,
              {},
              quotaStatus,
            ).pipe(Layer.provide(fixtureCurrentInstance)),
          ),
        );
      }),
  );

  it.effect(
    "shows the latest work at 15 minutes on a cached overview until the answer returns",
    () =>
      Effect.gen(function* () {
        const approved = yield* Ref.make<ReadonlyArray<RecordedApproval>>([]);
        const moved = yield* Ref.make<ItemLabelMutation | null>(null);
        const reads = yield* Ref.make(0);
        const revision = yield* Ref.make(Option.some(ProjectionRevision.make(1)));
        const notices: Array<TranscriptEntry> = [];
        const current = RunSnapshot.make({
          ...snapshot,
          run: Run.make({ ...snapshot.run, state: RunState.Running.make() }),
        });
        const append = (payload: AttemptChannel.OutboundPayload) =>
          notices.push(
            TranscriptEntry.make({
              sequence: TranscriptSequence.make(3000 + notices.length),
              attemptId,
              direction: "outbound",
              receivedAt: now,
              envelope: AttemptChannel.OutboundEnvelope.make({
                version: AttemptChannel.PROTOCOL_VERSION,
                attemptId,
                sequence: AttemptChannel.Sequence.make(3000 + notices.length),
                sentAt: now,
                payload,
              }),
            }),
          );
        yield* now.pipe(DateTime.toEpochMillis, TestClock.setTime);
        yield* Effect.gen(function* () {
          const operator = yield* Operator;
          const bus = yield* ChangeBus;
          const reminders = bus.open.pipe(
            Effect.map(({ history }) =>
              history.flatMap(({ changes }) =>
                changes.filter(({ target }) => target.kind === "attention"),
              ),
            ),
          );
          const waits = Effect.map(operator.overview, (view) =>
            view.needsYou.filter((need) => need._tag === "BackgroundWaitNeed"),
          );
          const report = (description: string) =>
            append(
              AttemptChannel.SessionEvent.make({
                event: BackgroundWorkUpdated.make({
                  session: child,
                  work: Option.some([
                    BackgroundWork.make({ id: "check", kind: "command", description }),
                  ]),
                }),
              }),
            );
          report("Running checks");
          append(
            AttemptChannel.SessionEvent.make({
              event: AnswerWaiting.make({ session: child, since: now }),
            }),
          );
          yield* TestClock.adjust("14 minutes");
          const early = yield* waits;
          assert.deepStrictEqual(early, []);
          const before = yield* reminders;
          assert.deepStrictEqual(before, []);
          report("Waiting for CI");
          yield* TestClock.adjust("1 minute");
          const published = yield* reminders;
          assert.deepStrictEqual(published, [
            {
              audience: { _tag: "Repository", repository },
              target: { kind: "attention", id: "instance" },
            },
          ]);
          const pending = yield* waits;
          assert.lengthOf(pending, 1);
          const need = pending[0];
          assert(need !== undefined);
          assert.strictEqual(need.attemptId, attemptId);
          assert.strictEqual(need.runId, current.run.id);
          assert.strictEqual(need.itemKey, current.itemKey);
          assert.deepStrictEqual(
            need.target,
            AttemptChannel.ChildTarget.make({ sessionId: child.id }),
          );
          assert.deepStrictEqual(need.since, now);
          assert.deepStrictEqual(
            need.work.map(({ kind, description }) => [kind, description]),
            [["command", "Waiting for CI"]],
          );
          assert.include(need.notice.message, "Waiting for CI");
          const viewer = {
            instance: yield* projectLoopsInstance,
            grants: [
              PermissionGrant.make({
                permission: "read",
                scope: ProjectScope.make({ project: ProjectId.make("alpha") }),
              }),
            ],
            member: true,
            admits: () => true,
            lists: () => true,
            pluginOperations: new Map(),
          };
          const view = yield* operator.overview;
          const memberNeed = personalOverview(viewer, view).needsYou.find(
            (entry) => entry._tag === "BackgroundWaitNeed",
          );
          assert(memberNeed?._tag === "BackgroundWaitNeed");
          assert.isFalse(memberNeed.can.intervene.allowed);
          const operatorNeed = personalOverview(
            { ...viewer, grants: alphaOperator },
            view,
          ).needsYou.find((entry) => entry._tag === "BackgroundWaitNeed");
          assert(operatorNeed?._tag === "BackgroundWaitNeed");
          assert.isTrue(operatorNeed.can.intervene.allowed);

          append(
            AttemptChannel.SessionEvent.make({
              event: BackgroundWorkUpdated.make({ session: child, work: Option.some([]) }),
            }),
          );
          const empty = yield* waits;
          assert.deepStrictEqual(empty, []);
          report("Checking again");
          const resumed = yield* waits;
          assert.lengthOf(resumed, 1);
          append(
            AttemptChannel.SessionEvent.make({ event: SessionFinished.make({ session: child }) }),
          );
          const finished = yield* waits;
          assert.deepStrictEqual(finished, []);
        }).pipe(
          Effect.provide(
            testLayer(
              approved,
              moved,
              reads,
              revision,
              current,
              noCycleBudgets,
              undefined,
              [],
              notices,
            ).pipe(Layer.provide(fixtureCurrentInstance)),
          ),
        );
      }).pipe(Effect.provide(changeBusLayer)),
  );

  it.effect(
    "refreshes worker attention on a cached overview, clears recovery, and resurfaces a later outage",
    () =>
      Effect.gen(function* () {
        const approved = yield* Ref.make<ReadonlyArray<RecordedApproval>>([]);
        const moved = yield* Ref.make<ItemLabelMutation | null>(null);
        const reads = yield* Ref.make(0);
        const revision = yield* Ref.make(Option.some(ProjectionRevision.make(1)));
        const notices: Array<TranscriptEntry> = [];
        const current = RunSnapshot.make({
          ...snapshot,
          run: Run.make({ ...snapshot.run, state: RunState.Running.make() }),
        });
        const append = (payload: AttemptChannel.OutboundPayload) =>
          notices.push(
            TranscriptEntry.make({
              sequence: TranscriptSequence.make(3000 + notices.length),
              attemptId,
              direction: "outbound",
              receivedAt: now,
              envelope: AttemptChannel.OutboundEnvelope.make({
                version: AttemptChannel.PROTOCOL_VERSION,
                attemptId,
                sequence: AttemptChannel.Sequence.make(3000 + notices.length),
                sentAt: now,
                payload,
              }),
            }),
          );
        const silent = (unansweredProbes: number, lastAnsweredAt = now) =>
          AttemptChannel.WorkerUnresponsive.make({
            worker: WorkerName.make("local"),
            lastAnsweredAt,
            reason: "SSH timed out",
            unansweredProbes,
          });
        yield* Effect.gen(function* () {
          const operator = yield* Operator;

          const workerNeeds = Effect.map(operator.overview, (view) =>
            view.needsYou.filter((need) => need._tag === "UnresponsiveWorkerNeed"),
          );
          append(silent(1));
          const workerAttention = yield* workerNeeds;
          assert.deepStrictEqual(workerAttention, []);
          append(silent(3));
          const needs = yield* workerNeeds;
          assert.lengthOf(needs, 1);
          const need = needs[0];
          assert(need !== undefined);
          assert.strictEqual(need.lastAnsweredAt, DateTime.formatIso(now));
          assert.deepStrictEqual(
            need.attempts.map(({ runId, attemptId }) => [runId, attemptId]),
            [[current.run.id, attemptId]],
          );
          const readsState = yield* Ref.get(reads);
          assert.strictEqual(readsState, 1, "worker notices do not need a board revision");

          yield* operator.dismissNeed(attentionKey(need));
          const currentWorkerAttention = yield* workerNeeds;
          assert.deepStrictEqual(currentWorkerAttention, []);

          const decodedValue13 = yield* operator.overview;
          assert(decodedValue13.dismissedNeeds.some((entry) => entry.id === need.id));
          append(
            AttemptChannel.WorkerResponsive.make({
              worker: need.worker,
              lastAnsweredAt: now,
              recovered: false,
            }),
          );
          const nextWorkerAttention = yield* workerNeeds;
          assert.deepStrictEqual(nextWorkerAttention, []);
          const decodedValue14 = yield* operator.overview;
          assert(!decodedValue14.dismissedNeeds.some((entry) => entry.id === need.id));
          append(silent(3));
          const updatedWorkerAttention = yield* workerNeeds;
          assert.lengthOf(updatedWorkerAttention, 1, "recovery prunes the previous dismissal");
          append(silent(3, DateTime.add(now, { minutes: 10 })));
          const latestWorkerAttention = yield* workerNeeds;
          assert.lengthOf(latestWorkerAttention, 1);
          append(
            AttemptChannel.WorkerResponsive.make({ worker: need.worker, lastAnsweredAt: now }),
          );
          const secondWorkerAttention = yield* workerNeeds;
          assert.deepStrictEqual(secondWorkerAttention, []);
        }).pipe(
          Effect.provide(
            testLayer(
              approved,
              moved,
              reads,
              revision,
              current,
              noCycleBudgets,
              undefined,
              [],
              notices,
            ).pipe(Layer.provide(fixtureCurrentInstance)),
          ),
        );
      }),
  );

  it.effect(
    "dismisses every projected entry across refreshes, keeps approval waiting, and restores badges with undo",
    () =>
      Effect.gen(function* () {
        const approved = yield* Ref.make<ReadonlyArray<RecordedApproval>>([]);
        const moved = yield* Ref.make<ItemLabelMutation | null>(null);
        const reads = yield* Ref.make(0);
        const revision = yield* Ref.make(Option.some(ProjectionRevision.make(1)));
        yield* Effect.gen(function* () {
          const operator = yield* Operator;

          const before = yield* operator.overview;
          for (const need of before.needsYou) {
            yield* operator.dismissNeed(attentionKey(known(need)));
          }

          const dismissed = yield* operator.overview;
          assert.deepStrictEqual(dismissed.needsYou, []);
          // A dismissed need is the same need; only its dismissal entries change.
          assert.deepStrictEqual(
            dismissed.dismissedNeeds.map(withoutCan),
            before.needsYou.map(withoutCan),
          );
          assert(
            dismissed.projects.every(
              ({ status, board }) =>
                status !== "needs-you" &&
                board.lanes.every(({ items }) => items.every(({ needsYou }) => !needsYou)),
            ),
          );

          const decodedValue15 = yield* operator.overview;
          assert.deepStrictEqual(decodedValue15.needsYou, []);

          const detail = yield* operator.detail(runId);
          assert.strictEqual(detail.run.state._tag, "Waiting");
          assert.strictEqual(detail.run.can.approve.allowed, true);
          const approvedState = yield* Ref.get(approved);
          assert.deepStrictEqual(approvedState, []);
          const approval = before.needsYou.find((need) => need._tag === "ApprovalNeed");
          assert(approval !== undefined);
          yield* operator.undoDismissNeed(attentionKey(approval));

          const restored = yield* operator.overview;
          assert.deepStrictEqual(restored.needsYou.map(withoutCan), [withoutCan(approval)]);
          assert.strictEqual(restored.projects[0]?.status, "needs-you");
          assert(
            restored.projects[0]?.board.lanes.some(({ items }) =>
              items.some((task) => task.needsYou),
            ),
          );
        }).pipe(
          Effect.provide(
            testLayer(approved, moved, reads, revision).pipe(Layer.provide(fixtureCurrentInstance)),
          ),
        );
      }),
  );

  it.effect(
    "shows poll-repository-changes decode diagnostics in the failure log and Needs attention",
    () =>
      Effect.gen(function* () {
        const operation = "poll-repository-changes";
        const fixtureInstance = yield* instance;
        const app = yield* GitHubApp.pipe(Effect.provide(testAppLayer));
        const client = HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(jsonKey(request.url.includes("/labels") ? [] : [{ unexpected: true }]), {
                headers: { "content-type": "application/json" },
              }),
            ),
          ),
        );
        const github = yield* GitHubPolling.pipe(
          Effect.provide(
            GitHubPolling.layer.pipe(
              Layer.provide(
                withAppIdentity(
                  Layer.succeed(GitHubApp)({
                    ...app,
                    installationToken: Effect.succeed(
                      InstallationToken.make({
                        value: Redacted.make("polling-test-token"),
                        expiresAt: DateTime.add(now, { hours: 1 }),
                        scope: InstallationWide.make(),
                      }),
                    ),
                  }),
                ),
              ),
              Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
              Layer.provide([NodeServices.layer, NodeCrypto.layer]),
            ),
          ),
        );
        const lines: Array<string> = [];
        const logger = Logger.make<unknown, void>(({ logLevel, message }) => {
          if (logLevel === "Error") lines.push(jsonKey(message));
        });
        const cycle = yield* Effect.gen(function* () {
          const polling = yield* TestPolling;

          const decodedValue16 = yield* polling.poll(fixtureInstance);
          assert.deepStrictEqual(decodedValue16.failures, []);

          const decodedValue17 = yield* polling.poll(fixtureInstance);
          assert.deepStrictEqual(decodedValue17.failures, []);

          return yield* polling.poll(fixtureInstance);
        }).pipe(Effect.provide(pollingTestLayer(github)), Effect.withLogger(logger));
        const failure = cycle.failures[0];
        assert(failure !== undefined);
        assert.strictEqual(failure.errorTag, "InvalidGitHubResponseError");
        assert.include(failure.message, operation);
        assert.include(failure.message, "number");
        const detail = failure.message.slice(
          `${operation}: GitHub returned a response in an unexpected format: `.length,
        );
        assert(
          lines.some(
            (line) =>
              line.includes(`"operation":"${operation}"`) &&
              line.includes(`"detail":${jsonKey(detail)}`),
          ),
        );

        const approved = yield* Ref.make<ReadonlyArray<RecordedApproval>>([]);
        const moved = yield* Ref.make<ItemLabelMutation | null>(null);
        const reads = yield* Ref.make(0);
        const revision = yield* Ref.make(Option.some(ProjectionRevision.make(1)));
        const overview = yield* Effect.gen(function* () {
          const operator = yield* Operator;

          return yield* operator.overview;
        }).pipe(
          Effect.provide(
            testLayer(
              approved,
              moved,
              reads,
              revision,
              snapshot,
              noCycleBudgets,
              undefined,
              [],
              [],
              [],
              Effect.succeed([]),
              {
                poll: Effect.succeedSome(cycle),
              },
            ).pipe(Layer.provide(fixtureCurrentInstance)),
          ),
        );
        const need = overview.needsYou.find((entry) => entry._tag === "SourceFailureNeed");
        assert(need !== undefined && need._tag === "SourceFailureNeed");
        assert.strictEqual(need.failure.code, "github.poll_failed");
        assert.strictEqual(need.failure.data["message"], failure.message);
      }),
  );

  it.effect("defers pruning until startup reports arrive, then removes obsolete dismissals", () =>
    Effect.gen(function* () {
      const approved = yield* Ref.make<ReadonlyArray<RecordedApproval>>([]);
      const moved = yield* Ref.make<ItemLabelMutation | null>(null);
      const reads = yield* Ref.make(0);
      const revision = yield* Ref.make(Option.some(ProjectionRevision.make(1)));
      const pollA = pollFailed({
        repository,
        errorTag: "ExpressionEvaluationError",
        message: "Loop review-issue failed on issue #31",
      });
      const pollB = pollFailed({
        ...pollA,
        message: "Loop review-issue failed on issue #32",
      });
      const otherRepository = RepositoryName.make("test/other");
      const scheduleA = scheduleTickFailed(repository, now);
      const scheduleB = scheduleTickFailed(otherRepository, now);
      const cronFailure = SourceFailureReport.make({
        key: "cron:invalid-cron",
        code: MessageCode.make("schedule.cron_failed"),
        data: {
          loop: "invalid-cron",
          cron: "0 2 * * *",
          tz: "Europe/Paris",
          message: "Could not compute cron boundaries",
        },
        severity: "error",
        repository: Option.none(),
        loop: Option.some(LoopName.make("invalid-cron")),
        repairs: [],
        cause: Option.none(),
      });
      const poll = pollCycle({
        failures: [pollA, pollB],
        preflightFindings: [
          labelNotCreated({
            repository,
            label: GitHubLabelName.make("ready-for-review"),
            errorTag: "GitHubApiError",
            message: "GitHub returned HTTP status 500",
          }),
        ],
      });
      const schedule: ReadonlyArray<SourceFailureReport> = [scheduleA, scheduleB, cronFailure];
      const latestPoll = yield* Ref.make(Option.some(poll));
      const latestSchedule = yield* Ref.make(Option.some(schedule));
      const ciReported = yield* Ref.make(false);
      yield* Effect.gen(function* () {
        const operator = yield* Operator;

        const before = yield* operator.overview;
        const failures = before.needsYou.filter((need) => need._tag === "SourceFailureNeed");
        assert.strictEqual(failures.length, 6);
        assert.strictEqual(new Set(failures.map(({ id }) => id)).size, 6);
        const dismissed = failures.filter(({ failure }) =>
          failure.code === "github.poll_failed"
            ? failure.data["message"] === pollB.message
            : failure.code !== "schedule.tick_failed" ||
              Option.contains(failure.repository, otherRepository),
        );
        for (const need of dismissed) {
          yield* operator.dismissNeed(attentionKey(need));
        }
        for (const [pollReport, scheduleReport] of [
          [Option.none<GitHubCycle>(), Option.none<ReadonlyArray<SourceFailureReport>>()],
          [Option.some(poll), Option.none<ReadonlyArray<SourceFailureReport>>()],
          [Option.none<GitHubCycle>(), Option.some(schedule)],
          [Option.some(poll), Option.some(schedule)],
        ] as const) {
          yield* Ref.set(latestPoll, pollReport);
          yield* Ref.set(latestSchedule, scheduleReport);
          for (let refresh = 0; refresh < 2; refresh++) {
            const starting = yield* operator.overview;
            const expected = dismissed.filter(({ source }) =>
              source === "schedule" ? Option.isSome(scheduleReport) : Option.isSome(pollReport),
            );
            assert.deepStrictEqual(byId(starting.dismissedNeeds), byId(expected));
            assert(!starting.needsYou.some((need) => dismissed.some(({ id }) => id === need.id)));
          }
        }
        // Both plugins reported, but the CI reconcile hasn't yet: the dismissal of a need that the
        // plugins no longer report stays.
        yield* Ref.set(latestPoll, Option.some(pollCycle({ ...poll, failures: [pollA] })));
        const beforeCi = yield* operator.overview;
        const pollBNeed = dismissed.find(
          ({ failure }) => failure.data["message"] === pollB.message,
        );
        assert(pollBNeed !== undefined);
        assert(!beforeCi.dismissedNeeds.some(({ id }) => id === pollBNeed.id));
        yield* Ref.set(latestPoll, Option.some(poll));
        const keptBeforeCi = yield* operator.overview;
        assert.deepStrictEqual(byId(keptBeforeCi.dismissedNeeds), byId(dismissed));
        yield* Ref.set(ciReported, true);
        for (const [pollFailures, scheduleFailures] of [
          [
            [pollB, pollA],
            [cronFailure, scheduleB, scheduleA],
          ],
          [[pollB], [scheduleB, cronFailure]],
        ] as const) {
          yield* Ref.set(latestPoll, Option.some(pollCycle({ ...poll, failures: pollFailures })));
          yield* Ref.set(latestSchedule, Option.some(scheduleFailures));

          const refreshed = yield* operator.overview;
          assert.deepStrictEqual(byId(refreshed.dismissedNeeds), byId(dismissed));
          assert(!refreshed.needsYou.some((need) => dismissed.some(({ id }) => id === need.id)));
        }
        yield* Ref.set(
          latestPoll,
          Option.some(
            pollCycle({
              ...poll,
              failures: [pollFailed({ ...pollB, message: "Expression changed" })],
              preflightFindings: [],
            }),
          ),
        );
        yield* Ref.set(
          latestSchedule,
          Option.some([scheduleTickFailed(otherRepository, DateTime.add(now, { minutes: 1 }))]),
        );

        const changed = yield* operator.overview;
        assert.deepStrictEqual(changed.dismissedNeeds, []);
        assert.strictEqual(
          changed.needsYou.filter((need) => need._tag === "SourceFailureNeed").length,
          2,
        );
        yield* Ref.set(latestPoll, Option.some(poll));
        yield* Ref.set(latestSchedule, Option.some(schedule));

        const recurring = yield* operator.overview;
        assert.deepStrictEqual(recurring.dismissedNeeds, []);
        assert.deepStrictEqual(
          recurring.needsYou.filter((need) => need._tag === "SourceFailureNeed"),
          failures,
        );

        yield* operator.overview;
        const readsAfterPruning = yield* Ref.get(reads);

        yield* operator.overview;
        const readsState = yield* Ref.get(reads);
        assert.strictEqual(readsState, readsAfterPruning);

        for (const need of failures) {
          yield* operator.dismissNeed(attentionKey(need));
        }
        yield* Ref.set(latestPoll, Option.none());
        yield* Ref.set(latestSchedule, Option.none());

        yield* operator.overview;
        yield* Ref.set(
          latestPoll,
          Option.some(pollCycle({ ...poll, failures: [], preflightFindings: [] })),
        );
        yield* Ref.set(latestSchedule, Option.some([]));

        yield* operator.overview;
        yield* Ref.set(latestPoll, Option.some(poll));
        yield* Ref.set(latestSchedule, Option.some(schedule));

        const decodedValue18 = yield* operator.overview;
        assert.deepStrictEqual(decodedValue18.dismissedNeeds, []);
      }).pipe(
        Effect.provide(
          testLayer(
            approved,
            moved,
            reads,
            revision,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            {
              poll: Ref.get(latestPoll),
              schedule: Ref.get(latestSchedule),
              ci: Ref.get(ciReported),
            },
          ).pipe(Layer.provide(fixtureCurrentInstance)),
        ),
      );
    }),
  );

  it.effect(
    "reads a failed Run's brief, its texts page by page, and its transcript newest first",
    () =>
      Effect.gen(function* () {
        const approved = yield* Ref.make<ReadonlyArray<RecordedApproval>>([]);
        const moved = yield* Ref.make<ItemLabelMutation | null>(null);
        const reads = yield* Ref.make(0);
        const revision = yield* Ref.make(Option.some(ProjectionRevision.make(1)));
        const original = snapshot.attempts[0];
        assert(original !== undefined);
        const task = `Review issue 31.\n${"Check the retry path once more. ".repeat(1_500)}`;
        const report = `The retry tests still fail.\n${'FAIL test/retry.test.ts ✗ "once"\n'.repeat(2_000)}`;
        const failed = RunSnapshot.make({
          ...snapshot,
          run: Run.make({ ...snapshot.run, state: RunState.Failed.make() }),
          task: AttemptTask.make(task),
          attempts: [
            Attempt.make({
              ...original,
              outcome: Option.some(
                AttemptFailed.make({ failure: AgentFailure.make({ message: "The tests fail." }) }),
              ),
              result: Option.some(StepResult.make({ message: report, facts: [], outputs: [] })),
            }),
          ],
        });
        yield* Effect.gen(function* () {
          const operator = yield* Operator;

          const brief = yield* operator.brief(runId);
          assert.isAtMost(jsonBytes(brief), PAGE_BYTES);
          assert.strictEqual(brief.task.length, task.length);
          assert.isBelow(brief.task.text.length, task.length);
          assert.isTrue(task.startsWith(brief.task.text));
          assert(brief.report !== null);
          assert.strictEqual(brief.report.attemptId, attemptId);
          assert.strictEqual(brief.report.report.length, report.length);
          const outcome = brief.run.attempts[0]?.outcome;
          assert(outcome?._tag === "Failed" && outcome.failure._tag === "AgentFailure");
          assert.strictEqual(outcome.failure.message, "The tests fail.");
          assert.strictEqual(brief.eventDedupKey, snapshot.event.dedupKey);

          for (const [part, whole, pages] of [
            ["task", task, 3],
            ["report", report, 4],
            ["event", jsonKey(snapshot.event.payload), 1],
            ["result", "", 1],
          ] as const) {
            const read: Array<string> = [];
            let offset: number | null = 0;
            while (offset !== null) {
              const page: RunTextPageView = yield* operator.runText(
                runId,
                part,
                Option.none(),
                offset,
              );
              assert.isAtMost(jsonBytes(page), PAGE_BYTES, part);
              assert.strictEqual(page.offset, offset);
              read.push(page.text);
              offset = page.nextOffset;
            }
            assert.strictEqual(read.join(""), whole, part);
            assert.strictEqual(read.length, pages, part);
          }
          const unknownAttempt = yield* operator
            .runText(runId, "report", Option.some(AttemptId.make("another")), 0)
            .pipe(Effect.flip);
          assert.strictEqual(unknownAttempt._tag, "TranscriptAttemptNotFoundError");

          // Follows `next` from the newest entry to the first, one bounded page at a time.
          const sequences: Array<number> = [];
          let pages = 0;
          let cursor: {
            readonly before: Option.Option<TranscriptSequence>;
            readonly offset: number;
          } | null = { before: Option.none(), offset: 0 };
          while (cursor !== null) {
            const page: RunTranscriptPageView = yield* operator.transcriptPage(
              runId,
              Option.some(attemptId),
              cursor.before,
              cursor.offset,
            );
            assert.isAtMost(jsonBytes(page), PAGE_BYTES);
            assert.strictEqual(page.attemptNumber, 1);
            sequences.push(...page.entries.map(({ sequence }) => sequence));
            pages += 1;
            cursor =
              page.next === null
                ? null
                : { before: Option.some(page.next.before), offset: page.next.offset };
          }
          assert.deepStrictEqual(sequences, transcript.map(({ sequence }) => sequence).reverse());
          assert.isAbove(pages, 2);
          const first = yield* operator.transcriptPage(
            runId,
            Option.none(),
            Option.some(TranscriptSequence.make(3)),
            0,
          );
          assert.deepStrictEqual(
            first.entries.map(({ sequence, kind, session, text }) => ({
              sequence,
              kind,
              session,
              text,
            })),
            [
              {
                sequence: TranscriptSequence.make(2),
                kind: "ToolStarted",
                session: child.id,
                text: jsonKey({ callId: "call-1", tool: "search", input: { issue: 31 } }),
              },
              {
                sequence: TranscriptSequence.make(1),
                kind: "TextOutput",
                session: parent.id,
                text: jsonKey({ text: "Parent update" }),
              },
            ],
          );
          assert.isNull(first.next);
        }).pipe(
          Effect.provide(
            testLayer(approved, moved, reads, revision, failed).pipe(
              Layer.provide(fixtureCurrentInstance),
            ),
          ),
        );
      }),
  );

  it.effect("offers CI labels in Needs attention only for a failure that kept a CI handoff", () =>
    Effect.gen(function* () {
      const approved = yield* Ref.make<ReadonlyArray<RecordedApproval>>([]);
      const moved = yield* Ref.make<ItemLabelMutation | null>(null);
      const reads = yield* Ref.make(0);
      const revision = yield* Ref.make(Option.some(ProjectionRevision.make(1)));
      const original = snapshot.attempts[0];
      assert(original !== undefined);
      const handoff = CiHandoff.make({
        pullRequest: GitHubItemNumber.make(828),
        head: CommitSha.make("a".repeat(40)),
        fixLoop: loopName,
        timeoutSeconds: 1800,
        onGreen: [],
        loopLabels: "recorded",
      });
      for (const unfinishedCi of [Option.none<CiHandoff>(), Option.some(handoff)]) {
        const failed = RunSnapshot.make({
          ...snapshot,
          run: Run.make({ ...snapshot.run, state: RunState.Failed.make({ unfinishedCi }) }),
          attempts: [
            Attempt.make({
              ...original,
              outcome: Option.some(
                AttemptFailed.make({
                  failure: InfraFailure.make({
                    message: "CI did not settle within 1800 seconds.",
                    cause: null,
                  }),
                }),
              ),
            }),
          ],
        });
        yield* Effect.gen(function* () {
          const overview = yield* (yield* Operator).overview;

          const need = overview.needsYou.find((entry) => entry._tag === "RunFailureNeed");
          assert(need?._tag === "RunFailureNeed");
          if (Option.isSome(unfinishedCi)) {
            assert.strictEqual(need.unfinishedCiAttemptId, original.id);
          } else {
            // Other failures keep the attention revision they had before the key existed.
            assert.isFalse("unfinishedCiAttemptId" in need);
            assert.notInclude(attentionKey(need).revision, "unfinishedCiAttemptId");
          }
        }).pipe(
          Effect.provide(
            testLayer(approved, moved, reads, revision, failed).pipe(
              Layer.provide(fixtureCurrentInstance),
            ),
          ),
        );
      }
    }),
  );

  it.effect("separates inline refusals, failed deliveries and skipped moments", () =>
    Effect.gen(function* () {
      const approved = yield* Ref.make<ReadonlyArray<RecordedApproval>>([]);
      const moved = yield* Ref.make<ItemLabelMutation | null>(null);
      const reads = yield* Ref.make(0);
      const revision = yield* Ref.make(Option.some(ProjectionRevision.make(1)));
      const original = snapshot.attempts[0];
      assert(original !== undefined);
      const failed = RunSnapshot.make({
        ...snapshot,
        run: Run.make({
          ...snapshot.run,
          state: RunState.Failed.make({ unfinishedCi: Option.none() }),
        }),
        attempts: [
          Attempt.make({
            ...original,
            outcome: Option.some(
              AttemptFailed.make({
                failure: QuestionFailure.make({ question: "Which transport?" }),
              }),
            ),
          }),
        ],
      });
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ directory: sqliteTempDirectory() });
      const database = localSqliteLayer(InstanceDirectory.make(directory));
      const services = yield* Layer.build(
        EffectApplications.layer.pipe(Layer.provideMerge(database)),
      );
      const sql = Context.get(services, SqlClient.SqlClient);
      const expansion = {
        momentId: 7,
        runId: failed.run.id,
        attemptId: original.id,
        loop: loopName,
        repository,
        moment: "failed",
        message: "Template engine failed",
      } as const;
      const records = Layer.succeed(EffectApplications, {
        ...Context.get(services, EffectApplications),
        expansionFailures: Effect.succeed([
          expansion,
          { ...expansion, momentId: 8, repository: RepositoryName.make("other/project") },
        ]),
      });
      const refuse = (effect: string, moment: string, message: string) =>
        sql`INSERT INTO usine_effect_applications
          (application_key,run_id,attempt_id,loop_name,repository,effect,origin,moment,target_key,
            args_json,state,deferred,started_at,ended_at,failure)
          VALUES (${effect + moment},${failed.run.id},${original.id},${loopName},${repository},
            ${effect},'driver',${moment},${failed.itemKey},'{"add":["ready-for-agent"],"remove":[]}',
            'failed',${moment === "failed" ? 1 : 0},'2026-12-03T10:00:00Z','2026-12-03T10:00:00Z',${message})`;
      const overviewFor = (current: RunSnapshot) =>
        Effect.gen(function* () {
          const overview = yield* (yield* Operator).overview;
          const need = overview.needsYou.find((entry) => entry._tag === "RunFailureNeed");
          assert(need?._tag === "RunFailureNeed");
          return {
            need,
            deliveries: overview.needsYou.filter((entry) => entry._tag === "EffectFailureNeed"),
            expansions: overview.needsYou.filter(
              (entry) => entry._tag === "EffectExpansionFailureNeed",
            ),
          };
        }).pipe(
          Effect.provide(
            testLayer(
              approved,
              moved,
              reads,
              revision,
              current,
              noCycleBudgets,
              undefined,
              [],
              [],
              [],
              undefined,
              {},
              undefined,
              undefined,
              new Map(),
              undefined,
              records,
            ).pipe(Layer.provide(fixtureCurrentInstance)),
          ),
        );

      yield* refuse("github.labels", "failed", "Closing change refused");
      const { need: applied, deliveries, expansions } = yield* overviewFor(failed);
      assert.strictEqual(expansions.length, 1);
      const [skipped] = expansions;
      assert(skipped !== undefined);
      assert.strictEqual(skipped.runId, failed.run.id);
      assert.strictEqual(skipped.attemptId, original.id);
      assert.strictEqual(skipped.id, "effect-moment:7");
      assert.include(skipped.notice.message, "when the run failed");
      assert.include(skipped.notice.message, "Template engine failed");
      assert.deepStrictEqual(skipped.notice.actions, []);
      assert.strictEqual(deliveries.length, 1);
      assert.strictEqual(deliveries[0]?.labelChangeFailure?.message, "Closing change refused");
      assert.include(
        deliveries[0]?.notice.message ?? "",
        "add ready-for-agent when the run failed",
      );
      assert.strictEqual(deliveries[0]?.notice.actions[0]?.label, "Retry label change");
      assert.isFalse("labelChangeFailure" in applied);
      assert.isFalse("effectFailures" in applied);
      assert.notInclude(attentionKey(applied).revision, "labelChangeFailure");

      yield* refuse("fixture.guard", "question", "Guard stopped");
      const { need: guarded } = yield* overviewFor(failed);
      assert.strictEqual(guarded.effectFailures?.[0].effect, "fixture.guard");
      assert.include(guarded.notice.message, "Which transport?");
      assert.include(guarded.notice.message, "fixture.guard after the question");
      assert.include(guarded.notice.message, "Guard stopped");

      yield* refuse("github.labels", "question", "Label does not exist");
      const { need } = yield* overviewFor(failed);
      assert.deepStrictEqual(
        need.labelChangeFailure,
        LabelChangeFailureView.make({
          moment: "question",
          added: [GitHubLabelName.make("ready-for-agent")],
          removed: [],
          message: "Label does not exist",
        }),
      );
      // Refusals on an earlier attempt do not belong on the latest failure.
      const [asked] = failed.attempts;
      assert(asked !== undefined);
      const retried = Attempt.make({
        ...original,
        outcome: Option.some(
          AttemptFailed.make({
            failure: InfraFailure.make({
              message: "Could not apply the loop's start labels",
              cause: "Label does not exist",
            }),
          }),
        ),
      });
      const retriedFirst = RunSnapshot.make({
        ...failed,
        attempts: [
          retried,
          Attempt.make({
            ...asked,
            id: AttemptId.make(`${original.id}-2`),
            number: AttemptNumber.make(2),
          }),
        ],
      });
      const { need: later } = yield* overviewFor(retriedFirst);
      assert.isFalse("labelChangeFailure" in later);
      assert.isFalse("effectFailures" in later);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "lists the outcomes to pick for a report without a valid outcome in Needs attention",
    () =>
      Effect.gen(function* () {
        const approved = yield* Ref.make<ReadonlyArray<RecordedApproval>>([]);
        const moved = yield* Ref.make<ItemLabelMutation | null>(null);
        const reads = yield* Ref.make(0);
        const revision = yield* Ref.make(Option.some(ProjectionRevision.make(1)));
        const original = snapshot.attempts[0];
        assert(original !== undefined);
        const outcomes = [OutcomeName.make("passed"), OutcomeName.make("findings")] as const;
        const failed = RunSnapshot.make({
          ...snapshot,
          run: Run.make({
            ...snapshot.run,
            state: RunState.Failed.make({ pickableOutcomes: Option.some(outcomes) }),
          }),
          attempts: [
            Attempt.make({
              ...original,
              outcome: Option.some(
                AttemptFailed.make({
                  failure: AgentFailure.make({
                    message: "The final report has no outcome marker, so usine applied no outcome.",
                  }),
                }),
              ),
            }),
          ],
        });
        const overview = yield* Effect.gen(function* () {
          return yield* (yield* Operator).overview;
        }).pipe(
          Effect.provide(
            testLayer(approved, moved, reads, revision, failed).pipe(
              Layer.provide(fixtureCurrentInstance),
            ),
          ),
        );
        const need = overview.needsYou.find((entry) => entry._tag === "RunFailureNeed");
        assert(need?._tag === "RunFailureNeed");
        assert.deepStrictEqual(
          need.outcomePick,
          OutcomePickView.make({ attemptId: original.id, outcomes }),
        );
      }),
  );

  it("offers no outcome to pick once the failure of the Run's latest Attempt is resolved", () => {
    const original = snapshot.attempts[0];
    assert(original !== undefined);
    const outcomes = [OutcomeName.make("passed"), OutcomeName.make("findings")] as const;
    const failed = RunSnapshot.make({
      ...snapshot,
      run: Run.make({
        ...snapshot.run,
        state: RunState.Failed.make({ pickableOutcomes: Option.some(outcomes) }),
      }),
      attempts: [
        Attempt.make({
          ...original,
          outcome: Option.some(
            AttemptFailed.make({
              failure: AgentFailure.make({
                message: "The final report has no outcome marker, so usine applied no outcome.",
              }),
            }),
          ),
        }),
      ],
    });
    assert.deepStrictEqual(
      runView(failed, new Set(), declaredWorkers([])).pickableOutcomes,
      outcomes,
    );
    const resolved = runView(
      RunSnapshot.make({ ...failed, resolvedFailureAttemptId: Option.some(original.id) }),
      new Set(),
      declaredWorkers([]),
    );
    assert.isFalse("pickableOutcomes" in resolved);
  });

  it.effect("clears only resolved failure attention and renews it for a later failed Attempt", () =>
    Effect.gen(function* () {
      const approved = yield* Ref.make<ReadonlyArray<RecordedApproval>>([]);
      const moved = yield* Ref.make<ItemLabelMutation | null>(null);
      const reads = yield* Ref.make(0);
      const revision = yield* Ref.make(Option.some(ProjectionRevision.make(1)));
      const original = snapshot.attempts[0];
      assert(original !== undefined);
      const failed = Attempt.make({
        ...original,
        outcome: Option.some(
          AttemptFailed.make({
            failure: GitHubPushFailure.make({
              repository,
              ref: "refs/heads/usine/salvage/run/1",
              message:
                "GitHub refused the push to basaltbytes/usine at refs/heads/usine/salvage/run/1 (HTTP 403). The token is a single-repository installation token. Permission denied to usine-test[bot].",
            }),
          }),
        ),
      });
      const later = Attempt.make({
        ...failed,
        id: AttemptId.make("later-failure"),
        number: AttemptNumber.make(2),
      });
      let dismissedFailure: ReturnType<typeof attentionKey> | undefined;
      for (const [attempts, resolved, needsAttention] of [
        [[failed], Option.none<AttemptId>(), true],
        [[failed], Option.some(failed.id), false],
        [[failed, later], Option.some(failed.id), true],
      ] as const) {
        const current = RunSnapshot.make({
          ...snapshot,
          run: Run.make({ ...snapshot.run, state: RunState.Failed.make() }),
          attempts,
          resolvedFailureAttemptId: resolved,
        });
        yield* Effect.gen(function* () {
          const operator = yield* Operator;

          const overview = yield* operator.overview;
          assert.strictEqual(
            overview.needsYou.some((need) => need._tag === "RunFailureNeed"),
            needsAttention,
          );
          assert.deepStrictEqual(
            overview.needsYou
              .filter((need) => need._tag !== "RunFailureNeed")
              .map((need) => need._tag),
            ["BoardProjectionNeed", "SourceFailureNeed", "SourceFailureNeed"],
          );
          const card = overview.projects[0]?.board.lanes
            .flatMap((lane) => lane.items)
            .find((item) => item.itemKey === itemKey);
          assert.strictEqual(card?.needsYou, needsAttention);
          assert.strictEqual(overview.projects[0]?.status, "needs-you");

          const detail = yield* operator.detail(runId);
          assert.strictEqual(detail.run.can.resolveFailure.allowed, needsAttention);
          assert.strictEqual(detail.run.can.retry.allowed, true);
          assert.strictEqual(detail.run.state._tag, "Failed");
          const failureNeed = overview.needsYou.find((need) => need._tag === "RunFailureNeed");
          if (failureNeed !== undefined) {
            assert(failureNeed.failure._tag === "GitHubPushFailure");
            const outcome = detail.run.attempts.at(-1)?.outcome;
            assert(outcome?._tag === "Failed");
            assert.deepStrictEqual(outcome.failure, failureNeed.failure);
            assert.include(failureNeed.failure.message, "single-repository installation token");
            if (dismissedFailure !== undefined)
              assert.deepStrictEqual(
                partitionNeeds([failureNeed], [dismissedFailure], overview.projects).needsYou,
                [failureNeed],
              );

            yield* operator.dismissNeed(attentionKey(failureNeed));
            dismissedFailure = attentionKey(failureNeed);

            const dismissed = yield* operator.overview;
            assert(!dismissed.needsYou.some((need) => need._tag === "RunFailureNeed"));

            const decodedValue19 = yield* operator.detail(runId);
            assert.strictEqual(decodedValue19.run.can.resolveFailure.allowed, true);
          }
        }).pipe(
          Effect.provide(
            testLayer(approved, moved, reads, revision, current).pipe(
              Layer.provide(fixtureCurrentInstance),
            ),
          ),
        );
      }
    }),
  );

  it.effect(
    "leaves the Runs of a repository usine.yaml no longer lists out of Needs attention",
    () =>
      Effect.gen(function* () {
        const fixtureInstance = yield* instance;
        const original = snapshot.attempts[0];
        assert(original !== undefined);
        const failed = RunSnapshot.make({
          ...snapshot,
          run: Run.make({ ...snapshot.run, state: RunState.Failed.make() }),
          attempts: [
            Attempt.make({
              ...original,
              outcome: Option.some(
                AttemptFailed.make({
                  failure: InfraFailure.make({
                    message: "Worker unavailable",
                    cause: "disconnected",
                  }),
                }),
              ),
            }),
          ],
        });
        const decodedValue20 = yield* Schema.decodeEffect(UsineConfig)({
          version: 1,
          repos: [{ name: "basaltbytes/site" }],
        });
        const elsewhere = LoadedInstance.make({
          ...fixtureInstance,
          config: decodedValue20,
        });
        const approved = yield* Ref.make<ReadonlyArray<RecordedApproval>>([]);
        const moved = yield* Ref.make<ItemLabelMutation | null>(null);
        const reads = yield* Ref.make(0);
        const revision = yield* Ref.make(Option.some(ProjectionRevision.make(1)));
        for (const [current, need] of [
          [snapshot, "ApprovalNeed"],
          [failed, "RunFailureNeed"],
        ] as const) {
          const needs = (loaded: LoadedInstance) =>
            Effect.gen(function* () {
              const overview = yield* (yield* Operator).overview;
              return overview.needsYou.map(({ _tag }) => _tag);
            }).pipe(
              Effect.provide(
                testLayer(approved, moved, reads, revision, current).pipe(
                  Layer.provide(fixedInstanceLayer(loaded)),
                ),
              ),
            );

          const attentionNeeds = yield* needs(fixtureInstance);
          assert.include(attentionNeeds, need);
          const currentAttentionNeeds = yield* needs(elsewhere);
          assert.notInclude(currentAttentionNeeds, need);
        }
      }),
  );

  it.effect("places a running Run's card by its Item's labels, else by its Event's labels", () =>
    Effect.gen(function* () {
      const fixtureInstance = yield* instance;
      const approved = yield* Ref.make<ReadonlyArray<RecordedApproval>>([]);
      const moved = yield* Ref.make<ItemLabelMutation | null>(null);
      const reads = yield* Ref.make(0);
      const revision = yield* Ref.make(Option.some(ProjectionRevision.make(1)));
      // Issue #31 has `ready` now; its Run was triggered while it had `ready-for-review`.
      const triggered = Event.make({
        ...snapshot.event,
        payload: { number: 31, labels: { totalCount: 1, nodes: [{ name: "ready-for-review" }] } },
      });
      // No lane has a label that #31 has now.
      const decodedValue22 = yield* Schema.decodeEffect(UsineConfig)({
        version: 1,
        repos: [
          {
            name: repository,
            lanes: [
              { name: "Triage", sources: [{ label: "triage" }] },
              {
                name: "In review",
                sources: [{ label: "ready-for-review" }, { state: "pr-open" }],
              },
              { name: "Issues", sources: [{ state: "issue-open" }] },
            ],
          },
        ],
      });
      const unlaned = LoadedInstance.make({
        ...fixtureInstance,
        config: decodedValue22,
      });
      const laneOf = (overview: FactoryOverview): string | undefined =>
        overview.projects[0]?.board.lanes.find(({ items }) =>
          items.some((item) => item.itemKey === itemKey),
        )?.name;
      for (const [loaded, state, lane, toLane] of [
        [fixtureInstance, RunState.Running.make(), "Ready", "In review"],
        [unlaned, RunState.Running.make(), "In review", "Triage"],
        [unlaned, RunState.Waiting.make(), "Issues", "In review"],
      ] as const) {
        const current = RunSnapshot.make({
          ...snapshot,
          event: triggered,
          run: Run.make({ ...snapshot.run, state }),
        });
        const recordedMoves: Array<BoardMoveRecord> = [];
        yield* Effect.gen(function* () {
          const operator = yield* Operator;
          const currentOverview = yield* operator.overview;
          assert.strictEqual(laneOf(currentOverview), lane);
          // A move records the lane the Board showed the card in.
          yield* operator.moveBoardItem(
            BoardMove.make({
              repository,
              item: CoreItemNumber.make(31),
              toLane: BoardLaneId.make(`authored:${toLane}`),
            }),
          );
          assert.deepStrictEqual(
            recordedMoves.map(({ fromLane, toLane: recordedTo }) => [fromLane, recordedTo]),
            [[lane, toLane]],
          );
        }).pipe(
          Effect.provide(
            testLayer(
              approved,
              moved,
              reads,
              revision,
              current,
              noCycleBudgets,
              undefined,
              [],
              [],
              recordedMoves,
            ).pipe(Layer.provide(fixedInstanceLayer(loaded))),
          ),
        );
      }
    }),
  );

  it("adds up Attempt time, ending an Attempt with no recorded end at its newest transcript row", () => {
    const original = snapshot.attempts[0];
    assert(original !== undefined);
    const closed = (id: string, startMinute: number, endMinute: number | null) =>
      Attempt.make({
        ...original,
        id: AttemptId.make(id),
        startedAt: DateTime.add(now, { minutes: startMinute }),
        outcome: Option.some(
          AttemptFailed.make({ failure: InfraFailure.make({ message: "Lost", cause: "gone" }) }),
        ),
        endedAt:
          endMinute === null
            ? Option.none()
            : Option.some(DateTime.add(now, { minutes: endMinute })),
      });
    const running = Attempt.make({
      ...original,
      id: AttemptId.make("open"),
      startedAt: DateTime.add(now, { minutes: 30 }),
    });
    const duration = runDuration(
      [closed("recorded", 0, 5), closed("legacy", 10, null), closed("silent", 20, null), running],
      new Map([[AttemptId.make("legacy"), DateTime.add(now, { minutes: 17 })]]),
    );
    assert.deepStrictEqual(
      { ...duration },
      { endedMillis: 12 * 60_000, runningSince: "2026-08-31T12:30:00.000Z", unmeasured: 1 },
    );
  });

  it.effect(
    "details the Run's Worker, how each Attempt's Worker is reached, Attempt time, why each Attempt began, and its tokens per session and pool, with a Claude Code child its Gateway paid with an API key among API keys",
    () =>
      Effect.gen(function* () {
        const fixtureInstance = yield* instance;
        const approved = yield* Ref.make<ReadonlyArray<RecordedApproval>>([]);
        const moved = yield* Ref.make<ItemLabelMutation | null>(null);
        const reads = yield* Ref.make(0);
        const revision = yield* Ref.make(Option.some(ProjectionRevision.make(1)));
        const original = snapshot.attempts[0];
        assert(original !== undefined);
        const failed = Attempt.make({
          ...original,
          outcome: Option.some(
            AttemptFailed.make({
              failure: InfraFailure.make({ message: "Worker unavailable", cause: "disconnected" }),
            }),
          ),
          endedAt: Option.some(DateTime.add(now, { minutes: 5 })),
          start: Option.some(StartedByEvent.make()),
        });
        const running = Attempt.make({
          ...original,
          id: retryAttemptId,
          number: AttemptNumber.make(2),
          worker: WorkerName.make("usine-worker-1"),
          startedAt: DateTime.add(now, { minutes: 6 }),
          start: Option.some(StartedByInfraRetry.make()),
          reattachedAt: Option.some(DateTime.add(now, { minutes: 9 })),
        });
        const current = RunSnapshot.make({
          ...snapshot,
          run: Run.make({ ...snapshot.run, state: RunState.Running.make() }),
          attempts: [failed, running],
        });
        // `instance` declares only `local`; this one also declares `usine-worker-1` over SSH.
        const decodedValue23 = yield* Schema.decodeEffect(UsineConfig)({
          version: 1,
          repos: [{ name: repository }],
          workers: [
            { name: "local", kind: "local" },
            {
              name: "usine-worker-1",
              kind: "ssh",
              destination: "usine-worker-1",
              root: "/home/usine/.usine",
            },
          ],
        });
        const declared = LoadedInstance.make({
          ...fixtureInstance,
          config: decodedValue23,
        });
        const currentInstance = yield* Ref.make(declared);
        const usageQueries: Array<AttemptId> = [];
        const laterReports: Array<TranscriptEntry> = [];
        yield* Effect.gen(function* () {
          const detail = yield* (yield* Operator).detail(runId);
          assert.strictEqual(detail.worker, "usine-worker-1");
          assert.deepStrictEqual(
            detail.run.attempts.map(({ workerAccess }) => workerAccess),
            [
              LocalWorkerAccess.make(),
              SshWorkerAccess.make({
                destination: SshDestination.make("usine-worker-1"),
                port: null,
              }),
            ],
          );
          assert.deepStrictEqual(
            { ...detail.duration },
            { endedMillis: 300_000, runningSince: "2026-08-31T12:06:00.000Z", unmeasured: 0 },
          );
          assert.deepStrictEqual(
            detail.run.attempts.map(({ start, reattachedAt }) => [start?._tag, reattachedAt]),
            [
              ["Event", null],
              ["InfraRetry", "2026-08-31T12:09:00.000Z"],
            ],
          );
          assert.strictEqual(detail.usage.tokens, 30_300);
          assert.deepStrictEqual(
            detail.usage.pools.map(
              ({ pool, tokens, cost }): readonly [string, number, object | null] => [
                pool,
                tokens,
                cost === null ? null : { ...cost },
              ],
            ),
            [
              ["apiKeys", 4_500, { usd: 1, estimate: false }],
              ["claudePlan", 20_000, { usd: 1.25, estimate: true }],
              ["chatgptPlan", 5_800, { usd: 0.4, estimate: true }],
            ],
          );
          // The Claude Code child on the local Worker used the Claude plan login; the one on the
          // SSH Worker used its Gateway's API key, priced at the model's rate.
          assert.deepStrictEqual(
            detail.usage.sessions.map(
              ({
                attemptId: attempt,
                session,
                pool,
                tokens,
                cost,
              }): readonly [string, string, string, number, object | null] => [
                attempt,
                session.id,
                pool,
                tokens,
                cost === null ? null : { ...cost },
              ],
            ),
            [
              [attemptId, "api-parent", "apiKeys", 1_500, { usd: 0.75, estimate: false }],
              [attemptId, "claude-child", "claudePlan", 20_000, { usd: 1.25, estimate: true }],
              [retryAttemptId, "plan-parent", "chatgptPlan", 800, { usd: 0.3, estimate: true }],
              [retryAttemptId, "codex-child", "chatgptPlan", 5_000, { usd: 0.1, estimate: true }],
              [
                retryAttemptId,
                "gateway-claude-child",
                "apiKeys",
                3_000,
                { usd: 0.25, estimate: false },
              ],
            ],
          );

          // The ended Attempt's reports are read once; the running one's on every read.
          yield* Ref.set(currentInstance, fixtureInstance);
          const again = yield* (yield* Operator).detail(runId);
          assert.strictEqual(again.usage.tokens, 30_300);
          assert.deepStrictEqual(
            again.run.attempts.map(({ workerAccess }) => workerAccess),
            [LocalWorkerAccess.make(), null],
          );
          assert.deepStrictEqual(usageQueries, [attemptId, retryAttemptId, retryAttemptId]);

          // The Board card sums its Runs the same way, from the same cache.
          yield* Ref.set(currentInstance, declared);
          const overview = yield* (yield* Operator).overview;
          const card = overview.projects[0]?.board.lanes
            .flatMap(({ items }) => items)
            .find((task) => boardTaskRuns(task).some(({ id }) => id === runId));
          assert(card !== undefined);
          assert.deepStrictEqual(
            {
              ...card.usage,
              pools: card.usage.pools.map(({ pool, tokens, cost, unpriced }) => [
                pool,
                tokens,
                cost?.usd ?? null,
                unpriced,
              ]),
              cost: card.usage.cost === null ? null : { ...card.usage.cost },
            },
            {
              durationMillis: 300_000,
              runningSince: ["2026-08-31T12:06:00.000Z"],
              unmeasured: 0,
              tokens: 30_300,
              pools: [
                ["apiKeys", 4_500, 1, false],
                ["claudePlan", 20_000, 1.25, false],
                ["chatgptPlan", 5_800, 0.4, false],
              ],
              cost: { usd: 2.65, estimate: true },
            },
          );
          assert.deepStrictEqual(usageQueries, [
            attemptId,
            retryAttemptId,
            retryAttemptId,
            retryAttemptId,
          ]);

          // A later token report doesn't change the projection revision, so the next read keeps the
          // cached overview, rereads the running Attempt, and counts the new tokens.
          laterReports.push(tokenReport(retryAttemptId, codexChild, 9_000, null, 2_000));

          const later = yield* (yield* Operator).overview;
          const laterCard = later.projects[0]?.board.lanes
            .flatMap(({ items }) => items)
            .find((task) => boardTaskRuns(task).some(({ id }) => id === runId));
          assert.strictEqual(laterCard?.usage.tokens, 34_300);
          assert.deepStrictEqual(
            laterCard?.usage.pools.map(({ pool, tokens }) => [pool, tokens]),
            [
              ["apiKeys", 4_500],
              ["claudePlan", 20_000],
              ["chatgptPlan", 9_800],
            ],
          );
          const readsState = yield* Ref.get(reads);
          assert.strictEqual(readsState, 1);
          assert.deepStrictEqual(usageQueries.slice(4), [retryAttemptId]);
          // Without a new report, the read returns the same overview.

          const currentOverview = yield* (yield* Operator).overview;
          assert.strictEqual(currentOverview, later);
        }).pipe(
          Effect.provide(
            testLayer(
              approved,
              moved,
              reads,
              revision,
              current,
              undefined,
              undefined,
              usageQueries,
              laterReports,
            ).pipe(Layer.provide(settableInstanceLayer(currentInstance))),
          ),
        );
      }),
  );

  it.effect("compares the loaded agent with the saved definition, including amendments", () =>
    Effect.gen(function* () {
      const fixtureInstance = yield* instance;
      const approved = yield* Ref.make<ReadonlyArray<RecordedApproval>>([]);
      const moved = yield* Ref.make<ItemLabelMutation | null>(null);
      const reads = yield* Ref.make(0);
      const revision = yield* Ref.make(Option.some(ProjectionRevision.make(1)));
      const replacement = AgentFile.make({ ...agentFile, harness: Harness.make("claude") });
      const reloaded = LoadedInstance.make({ ...fixtureInstance, agents: [replacement] });
      const amended = RunSnapshot.make({ ...snapshot, agent: replacement.agent });
      const changedPersona = LoadedInstance.make({
        ...fixtureInstance,
        agents: [
          AgentFile.make({ ...agentFile, persona: AgentPersona.make("Changed instructions") }),
        ],
      });
      const missing = LoadedInstance.make({ ...fixtureInstance, agents: [], loops: [] });
      for (const [saved, loaded, changed] of [
        [RunSnapshot.make({ ...snapshot, attempts: [] }), fixtureInstance, false],
        [snapshot, reloaded, true],
        [snapshot, changedPersona, true],
        [amended, reloaded, false],
        [snapshot, missing, false],
      ] as const) {
        const detail = yield* Effect.gen(function* () {
          return yield* (yield* Operator).detail(runId);
        }).pipe(
          Effect.provide(
            testLayer(approved, moved, reads, revision, saved).pipe(
              Layer.provide(fixedInstanceLayer(loaded)),
            ),
          ),
        );
        assert.deepStrictEqual(detail.run.agentBrain, saved.agent.brain);
        assert.strictEqual(detail.agentDefinitionChanged, changed);
      }
    }),
  );

  it.effect(
    "derives retry context from the selected roster agent and attributes input to the configured operator",
    () =>
      Effect.gen(function* () {
        const fixtureInstance = yield* instance;
        const approved = yield* Ref.make<ReadonlyArray<RecordedApproval>>([]);
        const moved = yield* Ref.make<ItemLabelMutation | null>(null);
        const reads = yield* Ref.make(0);
        const revision = yield* Ref.make(Option.some(ProjectionRevision.make(1)));
        const edits: Array<AttemptContext> = [];
        const retriedBy: Array<Option.Option<OperatorActor>> = [];
        const inputs: Array<AttemptChannel.Intervention> = [];
        const replacement = AgentFile.make({
          ...agentFile,
          name: AgentName.make("reviewer"),
          harness: Harness.make("codex"),
          model: ModelId.make("new-model"),
          persona: AgentPersona.make("Review the implementation"),
        });
        const configured = LoadedInstance.make({
          ...fixtureInstance,
          config: UsineConfig.make({
            ...fixtureInstance.config,
            operator: Option.some(OperatorLogin.make("Philippe")),
          }),
          agents: [agentFile, replacement],
        });
        const currentInstance = yield* Ref.make(configured);
        yield* Effect.gen(function* () {
          const operator = yield* Operator;
          yield* operator.editAndRetry(
            runId,
            EditAndRetry.make({
              task: AttemptTask.make("Correct the failed approach"),
              agent: replacement.name,
            }),
          );
          assert.deepStrictEqual(edits, [
            AttemptContext.make({
              task: AttemptTask.make("Correct the failed approach"),
              agent: replacement.agent,
            }),
          ]);
          const refused = yield* Effect.flip(
            operator.editAndRetry(
              runId,
              EditAndRetry.make({
                task: AttemptTask.make("Task"),
                agent: AgentName.make("missing"),
              }),
            ),
          );
          assert.strictEqual(refused._tag, "RosterAgentNotFoundError");
          assert.strictEqual(edits.length, 1);
          yield* operator.retry(runId);
          assert.deepStrictEqual(retriedBy, [
            Option.some(OperatorLogin.make("Philippe")),
            Option.some(OperatorLogin.make("Philippe")),
          ]);
          assert.strictEqual(edits.length, 1);
          const reloadedAgent = AgentFile.make({ ...replacement, name: agentFile.name });
          yield* Ref.set(
            currentInstance,
            LoadedInstance.make({ ...configured, agents: [reloadedAgent] }),
          );
          yield* operator.editAndRetry(
            runId,
            EditAndRetry.make({ task: snapshot.task, agent: agentFile.name }),
          );
          assert.deepStrictEqual(
            edits[1],
            AttemptContext.make({
              task: snapshot.task,
              agent: reloadedAgent.agent,
            }),
          );
          const input = yield* Schema.decodeEffect(SessionIntervention)({
            attemptId,
            action: { _tag: "Steer", message: "Continue" },
          });
          assert.strictEqual(input.target._tag, "Parent");
          yield* Ref.set(currentInstance, configured);
          yield* operator.intervene(runId, input);
          assert.deepStrictEqual(inputs, [
            AttemptChannel.Intervention.make({
              operator: "Philippe",
              target: AttemptChannel.ParentTarget.make(),
              action: input.action,
            }),
          ]);
        }).pipe(
          Effect.provide(
            testLayer(approved, moved, reads, revision, snapshot, noCycleBudgets, {
              retry: (_runId, request) =>
                Effect.sync(() => {
                  if (request === undefined) return;
                  retriedBy.push(request.requestedBy);
                  if (Option.isSome(request.amendment)) edits.push(request.amendment.value);
                }),
              intervene: (_runId, _attemptId, input) =>
                Effect.sync(() => {
                  inputs.push(input);
                }),
              runAgain: () => Effect.die("unused"),
            }).pipe(Layer.provide(settableInstanceLayer(currentInstance))),
          ),
        );
      }),
  );

  it.effect(
    "retries with the Run's effective task and the loaded definition of its Agent, without resending the task",
    () =>
      Effect.gen(function* () {
        const fixtureInstance = yield* instance;
        const approved = yield* Ref.make<ReadonlyArray<RecordedApproval>>([]);
        const moved = yield* Ref.make<ItemLabelMutation | null>(null);
        const reads = yield* Ref.make(0);
        const revision = yield* Ref.make(Option.some(ProjectionRevision.make(1)));
        const retries: Array<RetryRequest> = [];
        const corrected = AgentFile.make({ ...agentFile, model: ModelId.make("corrected-model") });
        const configured = LoadedInstance.make({
          ...fixtureInstance,
          config: UsineConfig.make({
            ...fixtureInstance.config,
            operator: Option.some(OperatorLogin.make("Philippe")),
          }),
          agents: [corrected],
        });
        const currentInstance = yield* Ref.make(configured);
        const retryLayer = (current: RunSnapshot) =>
          testLayer(approved, moved, reads, revision, current, noCycleBudgets, {
            retry: (_runId, request) =>
              Effect.sync(() => {
                if (request !== undefined) retries.push(request);
              }),
            intervene: () => Effect.die("unused"),
            runAgain: () => Effect.die("unused"),
          }).pipe(Layer.provide(settableInstanceLayer(currentInstance)));
        yield* Effect.gen(function* () {
          const operator = yield* Operator;
          yield* operator.retryWithCurrentAgent(runId);
          assert.deepStrictEqual(retries, [
            RetryRequest.make({
              requestedBy: Option.some(OperatorLogin.make("Philippe")),
              amendment: Option.some(
                AttemptContext.make({ task: snapshot.task, agent: corrected.agent }),
              ),
            }),
          ]);
          assert.notDeepEqual(corrected.agent, snapshot.agent);
        }).pipe(Effect.provide(retryLayer(snapshot)));

        const retired = RunSnapshot.make({
          ...snapshot,
          agent: Agent.make({ ...snapshot.agent, name: AgentName.make("retired") }),
        });
        const refused = yield* Effect.gen(function* () {
          return yield* Effect.flip((yield* Operator).retryWithCurrentAgent(runId));
        }).pipe(Effect.provide(retryLayer(retired)));
        assert.strictEqual(refused._tag, "RosterAgentNotFoundError");
        assert.strictEqual(retries.length, 1);
      }),
  );

  it.effect("picks a failed Run's outcome for its Attempt as the configured operator", () =>
    Effect.gen(function* () {
      const fixtureInstance = yield* instance;
      const approved = yield* Ref.make<ReadonlyArray<RecordedApproval>>([]);
      const moved = yield* Ref.make<ItemLabelMutation | null>(null);
      const reads = yield* Ref.make(0);
      const revision = yield* Ref.make(Option.some(ProjectionRevision.make(1)));
      const picks: Array<[RunId, AttemptId, OutcomeName, Option.Option<OperatorActor>]> = [];
      const configured = LoadedInstance.make({
        ...fixtureInstance,
        config: UsineConfig.make({
          ...fixtureInstance.config,
          operator: Option.some(OperatorLogin.make("Philippe")),
        }),
      });
      yield* Effect.gen(function* () {
        yield* (yield* Operator).pickOutcome(runId, attemptId, OutcomeName.make("passed"));
        assert.deepStrictEqual(picks, [
          [
            runId,
            attemptId,
            OutcomeName.make("passed"),
            Option.some(OperatorLogin.make("Philippe")),
          ],
        ]);
      }).pipe(
        Effect.provide(
          testLayer(approved, moved, reads, revision, snapshot, noCycleBudgets, {
            retry: () => Effect.die("unused"),
            intervene: () => Effect.die("unused"),
            runAgain: () => Effect.die("unused"),
            pickOutcome: (id, attempt, outcome, actor) =>
              Effect.sync(() => {
                picks.push([id, attempt, outcome, actor]);
              }),
          }).pipe(Layer.provide(fixedInstanceLayer(configured))),
        ),
      );
    }),
  );

  it.effect(
    "runs a Run again with its Loop file's gate, budget, and permissions, the selected roster Agent, and the configured operator",
    () =>
      Effect.gen(function* () {
        const fixtureInstance = yield* instance;
        const approved = yield* Ref.make<ReadonlyArray<RecordedApproval>>([]);
        const moved = yield* Ref.make<ItemLabelMutation | null>(null);
        const reads = yield* Ref.make(0);
        const revision = yield* Ref.make(Option.some(ProjectionRevision.make(1)));
        const requests: Array<[RunId, RunAgainRequest]> = [];
        const reviewer = AgentFile.make({
          ...agentFile,
          name: AgentName.make("reviewer"),
        });
        const configured = LoadedInstance.make({
          ...fixtureInstance,
          config: UsineConfig.make({
            ...fixtureInstance.config,
            operator: Option.some(OperatorLogin.make("Philippe")),
          }),
          agents: [agentFile, reviewer],
          loops: [LoopFile.make({ ...loop, maxCycles: CycleLimit.make(5), permissions: "read" })],
        });
        const opened = Claimed.make({
          eventId: EventId.make("run-again-event"),
          runId: RunId.make("run-opened-again"),
        });
        const currentInstance = yield* Ref.make(configured);
        yield* Effect.gen(function* () {
          const operator = yield* Operator;
          const edit = EditAndRetry.make({
            task: AttemptTask.make("Finish the review"),
            agent: reviewer.name,
          });
          const runAgainResult = yield* operator.runAgain(runId, edit);
          assert.deepStrictEqual(runAgainResult, opened);
          assert.deepStrictEqual(requests, [
            [
              runId,
              RunAgainRequest.make({
                step: loop.step,
                approval: "required",
                approvalReason: Option.some("Approval required: the loop requires approval"),
                cycleLimit: Option.some(CycleLimit.make(5)),
                permissions: "read",
                context: AttemptContext.make({
                  task: AttemptTask.make("Finish the review"),
                  agent: reviewer.agent,
                }),
                requestedBy: Option.some(OperatorLogin.make("Philippe")),
              }),
            ],
          ]);
          for (const [approval, expected] of [
            ['item.number == 99 && repo.owner == "basaltbytes"', "none"],
            ['item.labelEvents["ready-for-agent"].actor.type != "User"', "required"],
          ] as const) {
            const conditional = LoadedInstance.make({
              ...configured,
              loops: [LoopFile.make({ ...loop, approval: Source.make(approval) })],
            });
            yield* Ref.set(currentInstance, conditional);
            yield* operator.runAgain(runId, edit);
            assert.strictEqual(requests.at(-1)?.[1].approval, expected);
            (requests.at(-1)?.[1].approvalReason ?? Option.none()).pipe(Option.isSome, assert);
          }
          yield* Ref.set(currentInstance, configured);
          const unknownAgent = yield* Effect.flip(
            operator.runAgain(
              runId,
              EditAndRetry.make({ task: edit.task, agent: AgentName.make("missing") }),
            ),
          );
          assert.strictEqual(unknownAgent._tag, "RosterAgentNotFoundError");
          yield* Ref.set(currentInstance, LoadedInstance.make({ ...configured, loops: [] }));
          const retired = yield* Effect.flip(operator.runAgain(runId, edit));
          assert.strictEqual(retired._tag, "LoopNotFoundError");
          assert.strictEqual(requests.length, 3);
        }).pipe(
          Effect.provide(
            testLayer(approved, moved, reads, revision, snapshot, noCycleBudgets, {
              retry: () => Effect.die("unused"),
              intervene: () => Effect.die("unused"),
              runAgain: (id, request) =>
                Effect.sync(() => {
                  requests.push([id, request]);
                  return opened;
                }),
            }).pipe(Layer.provide(settableInstanceLayer(currentInstance))),
          ),
        );
      }),
  );

  it.effect("runs a Run again with the approval notes of the source of its Loop's stream", () =>
    Effect.gen(function* () {
      const fixtureInstance = yield* instance;
      const approved = yield* Ref.make<ReadonlyArray<RecordedApproval>>([]);
      const moved = yield* Ref.make<ItemLabelMutation | null>(null);
      const reads = yield* Ref.make(0);
      const revision = yield* Ref.make(Option.some(ProjectionRevision.make(1)));
      const requests: Array<RunAgainRequest> = [];
      const asked: Array<[SubscribedLoop, Source, Schema.Json]> = [];
      const conditional = LoopFile.make({ ...loop, approval: Source.make("true") });
      const configured = LoadedInstance.make({ ...fixtureInstance, loops: [conditional] });
      yield* Effect.gen(function* () {
        const operator = yield* Operator;
        const subscribedAt = yield* DateTime.now;
        yield* (yield* LoopSubscriptions).subscribe([{ loop: conditional.name, key: "trigger" }]);
        yield* TestClock.adjust("1 hour");
        yield* operator.runAgain(
          runId,
          EditAndRetry.make({ task: AttemptTask.make("Again"), agent: agentFile.name }),
        );
        assert.deepStrictEqual(
          asked.map(([subscribed, policy]) => [subscribed.name, subscribed.stream, policy]),
          [[conditional.name, issueStream.name, Source.make("true")]],
        );
        assert.deepStrictEqual(asked[0]?.[0].repositories, [repository]);
        // The loop keeps the time it was subscribed, and the handler reads the Run's Event.
        assert.deepStrictEqual(asked[0]?.[0].since, subscribedAt);
        assert.deepStrictEqual(asked[0]?.[2], snapshot.event.payload);
        assert.strictEqual(requests[0]?.approval, "required");
        assert.deepStrictEqual(
          requests[0]?.approvalReason,
          Option.some("Approval required: condition evaluated to true (true). Noted by the source"),
        );
      }).pipe(
        Effect.provide(
          testLayer(
            approved,
            moved,
            reads,
            revision,
            snapshot,
            noCycleBudgets,
            {
              retry: () => Effect.die("unused"),
              intervene: () => Effect.die("unused"),
              runAgain: (_id, request) =>
                Effect.sync(() => {
                  requests.push(request);
                  return Claimed.make({
                    eventId: EventId.make("run-again-event"),
                    runId: RunId.make("run-opened-again"),
                  });
                }),
            },
            [],
            [],
            [],
            Effect.succeed([]),
            {},
            WorkerStatus.idle,
            Effect.succeedNone,
            new Map(),
            Effect.succeed([]),
            noEffectApplications,
            testAppLayer,
            noMerging,
            (subscribed, policy, payload) => {
              asked.push([subscribed, policy, payload]);
              return { required: Option.none(), notes: ["Noted by the source"] };
            },
          ).pipe(Layer.provide(fixedInstanceLayer(configured))),
        ),
      );
    }),
  );

  it.effect("projects Item-level exhaustion without a new Run and answers the exact Ask", () =>
    Effect.gen(function* () {
      const ask = CycleBudgetAsk.make({
        id: CycleBudgetAskId.make("exhausted-round"),
        itemKey,
        repository,
        loop: loopName,
        limit: CycleLimit.make(3),
        counts: [
          LoopCycleCount.make({
            loop: loopName,
            admitted: CycleCount.make(3),
            completed: CycleCount.make(3),
          }),
        ],
      });
      const asks = yield* Ref.make<ReadonlyArray<CycleBudgetAsk>>([ask]);
      const answered = yield* Ref.make<
        ReadonlyArray<{ readonly id: CycleBudgetAskId; readonly event: Event }>
      >([]);
      const approved = yield* Ref.make<ReadonlyArray<RecordedApproval>>([]);
      const moved = yield* Ref.make<ItemLabelMutation | null>(null);
      const reads = yield* Ref.make(0);
      const revision = yield* Ref.make(Option.some(ProjectionRevision.make(1)));
      const budgets = Layer.succeed(CycleBudgets)({
        generation: () => Effect.succeed(CycleGeneration.make(0)),
        asks: Ref.get(asks),
        resetRepository: () => Effect.succeedNone,
        pendingResets: Effect.succeed([]),
        acknowledgeReset: () => Effect.die("unused"),
        markResetsSeen: () => Effect.die("unused"),
        close: () => Effect.die("unused"),
        reset: (id, event) =>
          Effect.gen(function* () {
            yield* Ref.update(answered, (values) => [...values, { id, event }]);
            yield* Ref.set(asks, []);
            yield* Ref.set(revision, Option.some(ProjectionRevision.make(2)));
            return [EventId.make("blocked-ci-fix")];
          }),
      });
      yield* Effect.gen(function* () {
        const operator = yield* Operator;

        const overview = yield* operator.overview;
        const need = overview.needsYou.find((need) => need._tag === "CycleBudgetNeed");
        assert(need?._tag === "CycleBudgetNeed");
        assert.deepStrictEqual(need.ask, ask);
        assert.strictEqual(overview.projects[0]?.status, "needs-you");
        assert(
          overview.projects[0]?.board.lanes.some((lane) =>
            lane.items.some((card) => card.itemKey === itemKey && card.needsYou),
          ),
        );

        yield* operator.dismissNeed(attentionKey(need));

        const dismissed = yield* operator.overview;
        assert(!dismissed.needsYou.some((entry) => entry.id === need.id));
        assert(dismissed.dismissedNeeds.some((entry) => entry.id === need.id));
        const asksState = yield* Ref.get(asks);
        assert.deepStrictEqual(asksState, [ask]);
        const answeredState = yield* Ref.get(answered);
        assert.deepStrictEqual(answeredState, []);
        const nextRound = CycleBudgetAsk.make({
          ...ask,
          counts: [
            LoopCycleCount.make({
              loop: loopName,
              admitted: CycleCount.make(4),
              completed: CycleCount.make(3),
            }),
          ],
        });
        yield* Ref.set(asks, [nextRound]);
        yield* Ref.update(
          revision,
          Option.map((value) => ProjectionRevision.make(value + 1)),
        );

        const changed = yield* operator.overview;
        const changedNeed = changed.needsYou.find((entry) => entry.id === need.id);
        assert(changedNeed !== undefined);
        assert(!changed.dismissedNeeds.some((entry) => entry.id === need.id));

        yield* operator.dismissNeed(attentionKey(known(changedNeed)));
        yield* operator.undoDismissNeed(attentionKey(known(changedNeed)));

        const decodedValue30 = yield* operator.overview;
        assert(decodedValue30.needsYou.some((entry) => entry.id === need.id));

        yield* Ref.set(asks, [CycleBudgetAsk.make({ ...ask, itemKey: alertKey })]);
        yield* Ref.set(revision, Option.some(ProjectionRevision.make(3)));
        const alertOverview = yield* operator.overview;
        const alert = alertOverview.needsYou.find((need) => need._tag === "CycleBudgetNeed");
        assert(alert?._tag === "CycleBudgetNeed");
        assert.strictEqual(alert.itemLabel, "Disk alert");
        assert.strictEqual(alert.itemUrl, null);
        yield* Ref.set(asks, [ask]);
        const reset = yield* operator.resetCycleBudget(ask.id);
        assert.deepStrictEqual(reset.replayedCiFixEventIds, [EventId.make("blocked-ci-fix")]);
        const answers = yield* Ref.get(answered);
        assert.strictEqual(answers[0]?.id, ask.id);
        assert.strictEqual(answers[0]?.event.id, `cycle-budget-reset:${ask.id}`);

        const refreshed = yield* operator.overview;
        assert(!refreshed.needsYou.some((need) => need._tag === "CycleBudgetNeed"));
      }).pipe(
        Effect.provide(
          testLayer(approved, moved, reads, revision, snapshot, budgets).pipe(
            Layer.provide(fixtureCurrentInstance),
          ),
        ),
      );
    }),
  );

  it.effect(
    "rejects approving a Run that already left its gate and keeps it out of needs-you",
    () =>
      Effect.gen(function* () {
        const approved = yield* Ref.make<ReadonlyArray<RecordedApproval>>([]);
        const movedLabels = yield* Ref.make<ItemLabelMutation | null>(null);
        const overviewReads = yield* Ref.make(0);
        const projectionRevision = yield* Ref.make(Option.some(ProjectionRevision.make(1)));
        const earlierApproval = ApprovalSource.make({
          channel: "ui",
          approver: Option.some(OperatorLogin.make("Philippe")),
        });
        const queued = RunSnapshot.make({
          ...snapshot,
          run: Run.make({ ...snapshot.run, state: RunState.Queued.make() }),
          approval: Option.some(
            RunApproval.make({ approvedAt: now, source: Option.some(earlierApproval) }),
          ),
        });
        yield* Effect.gen(function* () {
          const operator = yield* Operator;

          const rejected = yield* operator.approve(runId).pipe(Effect.flip);
          assert(rejected._tag === "RunOperationRejectedError");
          assert.strictEqual(rejected.state, "Queued");
          const approvedState = yield* Ref.get(approved);
          assert.deepStrictEqual(approvedState, []);

          const overview = yield* operator.overview;
          assert(overview._tag === "Ready");
          const run = overview.projects[0]?.runs?.[0];
          assert(run !== undefined);
          assert.strictEqual(run.state._tag, "Queued");
          assert.strictEqual(run.can.approve.allowed, false);
          assert.strictEqual(run.can.cancel.allowed, true);
          // The overview and the detail both show who approved, when, and from where.
          const shown = ApprovalView.make({
            approvedAt: DateTime.formatIso(now),
            source: earlierApproval,
          });
          assert.deepStrictEqual(run.approval, shown);

          const decodedValue31 = yield* operator.detail(runId);
          assert.deepStrictEqual(decodedValue31.run.approval, shown);
          // The fixture's malformed Item, poll failure, and preflight finding still need the
          // operator; the Run does not.
          assert.deepStrictEqual(
            overview.needsYou.map((need) => need._tag),
            ["BoardProjectionNeed", "SourceFailureNeed", "SourceFailureNeed"],
          );
        }).pipe(
          Effect.provide(
            testLayer(approved, movedLabels, overviewReads, projectionRevision, queued).pipe(
              Layer.provide(fixtureCurrentInstance),
            ),
          ),
        );
      }),
  );

  it.effect("projects needs-you state and protocol child activity without recursive nesting", () =>
    Effect.gen(function* () {
      const fixtureInstance = yield* instance;
      const approved = yield* Ref.make<ReadonlyArray<RecordedApproval>>([]);
      const movedLabels = yield* Ref.make<ItemLabelMutation | null>(null);
      const overviewReads = yield* Ref.make(0);
      const projectionRevision = yield* Ref.make(Option.some(ProjectionRevision.make(1)));
      const currentInstance = yield* Ref.make(fixtureInstance);
      yield* Effect.gen(function* () {
        const operator = yield* Operator;
        const [overview] = yield* Effect.all([operator.overview, operator.overview], {
          concurrency: "unbounded",
        });
        assert(overview !== undefined);
        const overviewReadsState = yield* Ref.get(overviewReads);
        assert.strictEqual(overviewReadsState, 1);
        yield* Ref.set(projectionRevision, Option.some(ProjectionRevision.make(2)));

        yield* operator.overview;
        const currentOverviewReadsState = yield* Ref.get(overviewReads);
        assert.strictEqual(currentOverviewReadsState, 2);
        // A missing invalidation singleton must bypass the cache entirely.
        yield* Ref.set(projectionRevision, Option.none());

        yield* operator.overview;

        yield* operator.overview;
        const nextOverviewReadsState = yield* Ref.get(overviewReads);
        assert.strictEqual(nextOverviewReadsState, 4);
        // Bypassing the cache also clears its old token: once revision
        // tracking recovers, the first request must rebuild the projection.
        yield* Ref.set(projectionRevision, Option.some(ProjectionRevision.make(2)));

        yield* operator.overview;
        const updatedOverviewReadsState = yield* Ref.get(overviewReads);
        assert.strictEqual(updatedOverviewReadsState, 5);
        assert.strictEqual(overview.projects[0]?.status, "needs-you");
        assert.strictEqual(overview.loops[0]?.paused, true);
        assert.strictEqual(overview.projects[0]?.runs?.[0]?.loopPaused, true);
        assert.strictEqual(overview.projects[0]?.board.lanes[0]?.name, "Ready");
        assert.strictEqual(overview.projects[0]?.board.lanes[0]?.items[0]?.run?.id, runId);
        assert.strictEqual(overview.projects[0]?.board.lanes[0]?.items[0]?.needsYou, true);
        assert.strictEqual(overview.projects[0]?.board.failures.length, 1);
        assert.strictEqual(overview.projects[0]?.preflightFindings[0]?.label, "ready-for-review");
        assert.strictEqual(
          overview.projects[0]?.board.failures[0]?.itemKey,
          "github:basaltbytes/usine:32",
        );
        assert.deepStrictEqual(
          overview.needsYou.map(({ _tag }) => _tag),
          ["ApprovalNeed", "BoardProjectionNeed", "SourceFailureNeed", "SourceFailureNeed"],
        );
        // The approval links the Item its Run works on, as the card shows it.
        const approval = overview.needsYou[0];
        assert(approval?._tag === "ApprovalNeed");
        assert.deepStrictEqual(
          approval.item,
          overview.projects[0]?.board.lanes[0]?.items[0]?.items[0],
        );

        const detail = yield* operator.detail(runId, ColdTranscriptRequest.make());
        assert.strictEqual(detail.eventDedupKey, snapshot.event.dedupKey);
        assert.deepStrictEqual(detail.eventPayload, { number: 31 });
        assert.strictEqual(detail.run.attempts[0]?.number, 1);
        assert.strictEqual(detail.transcript.length, 500);
        assert.strictEqual(detail.transcript[0]?.sequence, 3);
        assert.strictEqual(detail.transcript[0]?.payload._tag, "SessionEvent");
        assert.strictEqual(detail.earlierTranscript[0]?.attemptId, attemptId);
        assert.strictEqual(detail.earlierTranscript[0]?.before, 3);

        const tail = yield* operator.detail(
          runId,
          TailTranscriptRequest.make({ after: TranscriptSequence.make(1) }),
        );
        assert.strictEqual(tail.transcript.length, 500);
        assert.strictEqual(tail.transcript[0]?.sequence, 2);
        assert.strictEqual(tail.transcript.at(-1)?.sequence, 501);
        assert.deepStrictEqual(tail.earlierTranscript, []);

        const remainingTail = yield* operator.detail(
          runId,
          TailTranscriptRequest.make({ after: TranscriptSequence.make(501) }),
        );
        assert.deepStrictEqual(
          remainingTail.transcript.map(({ sequence }) => sequence),
          [502],
        );

        const earlier = yield* operator.detail(
          runId,
          EarlierTranscriptRequest.make({
            attemptId,
            before: TranscriptSequence.make(3),
          }),
        );
        assert.deepStrictEqual(
          earlier.transcript.map(({ sequence }) => sequence),
          [1, 2],
        );
        const childPayload = earlier.transcript[1]?.payload;
        assert(childPayload?._tag === "SessionEvent");
        assert.strictEqual(childPayload.event.session._tag, "ChildSession");
        assert.strictEqual(childPayload.event.session.id, child.id);
        assert.deepStrictEqual(earlier.earlierTranscript, []);

        const wrongAttempt = yield* operator
          .detail(
            runId,
            EarlierTranscriptRequest.make({
              attemptId: AttemptId.make("another-attempt"),
              before: TranscriptSequence.make(3),
            }),
          )
          .pipe(Effect.flip);
        assert.strictEqual(wrongAttempt._tag, "TranscriptAttemptNotFoundError");

        assert.strictEqual(overview.projects[0]?.runs?.[0]?.approval, null);
        const configured = LoadedInstance.make({
          ...fixtureInstance,
          config: UsineConfig.make({
            ...fixtureInstance.config,
            operator: Option.some(OperatorLogin.make("Philippe")),
          }),
        });
        yield* Ref.set(currentInstance, configured);
        yield* operator
          .approve(runId)
          .pipe(Effect.provideService(ActingMember, Option.some(OperatorLogin.make("alice"))));
        const approvals = yield* Ref.get(approved);
        const recorded = approvals[0];
        assert(recorded !== undefined);
        assert.strictEqual(recorded.runId, runId);
        // The authenticated member overrides the historical operator setting.
        assert.deepStrictEqual(
          recorded.source,
          ApprovalSource.make({
            channel: "ui",
            approver: Option.some(OperatorLogin.make("alice")),
          }),
        );
        // The approval Event is recorded whole: a deterministic identity for idempotent re-approval
        // and a typed payload.
        assert.strictEqual<string>(recorded.event.id, recorded.event.dedupKey);
        const decodedValue10 = jsonKey(["operator-approval", runId]);
        assert.strictEqual<string>(recorded.event.dedupKey, decodedValue10);
        assert.deepStrictEqual(recorded.event.payload, {
          runId,
          decision: "approved",
        });

        yield* Ref.set(currentInstance, fixtureInstance);
        yield* operator.moveBoardItem(
          BoardMove.make({
            repository,
            item: CoreItemNumber.make(31),
            toLane: BoardLaneId.make("authored:In review"),
          }),
        );
        const mutation = yield* Ref.get(movedLabels);
        assert(mutation !== null);
        assert.deepStrictEqual(mutation.add, ["ready-for-review"]);
        assert.deepStrictEqual(mutation.remove, ["ready"]);
      }).pipe(
        Effect.provide(
          testLayer(approved, movedLabels, overviewReads, projectionRevision).pipe(
            Layer.provide(settableInstanceLayer(currentInstance)),
          ),
        ),
      );
    }),
  );

  it.effect(
    "rejects Board moves onto unknown destinations and read-only lanes before writing labels",
    () =>
      Effect.gen(function* () {
        const fixtureInstance = yield* instance;
        const logs: Array<ReadonlyArray<unknown>> = [];
        const approved = yield* Ref.make<ReadonlyArray<RecordedApproval>>([]);
        const movedLabels = yield* Ref.make<ItemLabelMutation | null>(null);
        const overviewReads = yield* Ref.make(0);
        const projectionRevision = yield* Ref.make(Option.some(ProjectionRevision.make(1)));
        const currentInstance = yield* Ref.make(fixtureInstance);
        yield* Effect.gen(function* () {
          const operator = yield* Operator;
          const rejected = (target: RepositoryName, item: number, toLane: string) =>
            operator
              .moveBoardItem(
                BoardMove.make({
                  repository: target,
                  item: CoreItemNumber.make(item),
                  toLane: BoardLaneId.make(toLane),
                }),
              )
              .pipe(Effect.flip);
          const unknownProject = yield* rejected(
            RepositoryName.make("basaltbytes/elsewhere"),
            31,
            "authored:In review",
          );
          assert.strictEqual(unknownProject._tag, "BoardProjectNotFoundError");
          const unknownItem = yield* rejected(repository, 404, "authored:In review");
          assert.strictEqual(unknownItem._tag, "BoardItemNotFoundError");
          const unknownLane = yield* rejected(repository, 31, "authored:Nowhere");
          assert.strictEqual(unknownLane._tag, "BoardLaneNotFoundError");
          const stateLane = yield* rejected(repository, 31, "fallback:unmapped");
          assert.strictEqual(stateLane._tag, "BoardLaneReadOnlyError");
          const decodedValue32 = yield* Schema.decodeEffect(UsineConfig)({
            version: 1,
            repos: [{ name: repository }],
          });
          const proposed = LoadedInstance.make({
            ...fixtureInstance,
            config: decodedValue32,
          });
          yield* Ref.set(currentInstance, proposed);
          const proposedLane = yield* operator
            .moveBoardItem(
              BoardMove.make({
                repository,
                item: CoreItemNumber.make(31),
                toLane: BoardLaneId.make("proposed:ready-for-review"),
              }),
            )
            .pipe(Effect.flip);
          assert.strictEqual(proposedLane._tag, "BoardLaneReadOnlyError");
          const movedLabelsState = yield* Ref.get(movedLabels);
          assert.strictEqual(movedLabelsState, null);
          assert.deepStrictEqual(logs, [
            [
              "Board move rejected",
              {
                errorTag: "BoardProjectNotFoundError",
                message: 'Project "basaltbytes/elsewhere" was not found.',
              },
            ],
            [
              "Board move rejected",
              {
                errorTag: "BoardItemNotFoundError",
                message: "Item basaltbytes/usine#404 was not found on the board.",
              },
            ],
            [
              "Board move rejected",
              {
                errorTag: "BoardLaneNotFoundError",
                message: 'Lane "authored:Nowhere" was not found on the board.',
              },
            ],
            [
              "Board move rejected",
              {
                errorTag: "BoardLaneReadOnlyError",
                message:
                  'Lane "fallback:unmapped" is read-only. To move items, configure label-backed lanes in usine.yaml.',
              },
            ],
            [
              "Board move rejected",
              {
                errorTag: "BoardLaneReadOnlyError",
                message:
                  'Lane "proposed:ready-for-review" is read-only. To move items, configure label-backed lanes in usine.yaml.',
              },
            ],
          ]);
        }).pipe(
          Effect.withLogger(
            Logger.make<unknown, void>(({ message }) => {
              if (Array.isArray(message) && message[0] === "Board move rejected")
                logs.push(message);
            }),
          ),
          Effect.provide(
            testLayer(approved, movedLabels, overviewReads, projectionRevision).pipe(
              Layer.provide(settableInstanceLayer(currentInstance)),
            ),
          ),
        );
      }),
  );

  it.effect("lists the Attempts of a Worker that usine.yaml no longer declares once", () =>
    Effect.gen(function* () {
      const fixtureInstance = yield* instance;
      const approved = yield* Ref.make<ReadonlyArray<RecordedApproval>>([]);
      const moved = yield* Ref.make<ItemLabelMutation | null>(null);
      const reads = yield* Ref.make(0);
      const revision = yield* Ref.make(Option.some(ProjectionRevision.make(1)));
      const currentInstance = yield* Ref.make(fixtureInstance);
      yield* Effect.gen(function* () {
        const operator = yield* Operator;
        const unconfiguredNeeds = (current: LoadedInstance) =>
          Ref.set(currentInstance, current).pipe(
            Effect.andThen(operator.overview),
            Effect.map(({ needsYou }) =>
              needsYou.filter((need) => need._tag === "UnconfiguredWorkerNeed"),
            ),
          );

        // The reader reports three Attempts on `local`, the Worker `instance` declares, one of them open.
        const unconfiguredAttention = yield* unconfiguredNeeds(fixtureInstance);
        assert.deepStrictEqual(unconfiguredAttention, []);
        // A reload that changes only the Worker leaves the runtime store as it
        // was; the overview must not answer from its cache.
        const switched = LoadedInstance.make({
          ...fixtureInstance,
          config: UsineConfig.make({
            ...fixtureInstance.config,
            workers: [
              LocalWorker.make({
                name: WorkerName.make("laptop"),
                kind: "local",
                maxConcurrentAttempts: 1,
              }),
            ],
          }),
        });
        // The reload removed `local` while it still runs one Attempt.
        const needs = yield* unconfiguredNeeds(switched);
        assert.deepStrictEqual(
          needs.map(({ id, worker, attempts, running }) => [id, worker, attempts, running]),
          [["unconfigured-worker:local", "local", 3, 1]],
        );
        const encoded = yield* Schema.encodeUnknownEffect(ReadyOverview)(
          ReadyOverview.make({ projects: [], loops: [], needsYou: needs, webPages: "all" }),
        );
        const decodedValue34 = yield* Schema.decodeEffect(ReadyOverview)(encoded);
        assert.deepStrictEqual(decodedValue34.needsYou, needs);
      }).pipe(
        Effect.provide(
          testLayer(approved, moved, reads, revision).pipe(
            Layer.provide(settableInstanceLayer(currentInstance)),
          ),
        ),
      );
    }),
  );

  it.effect(
    "lists a closed Attempt whose parent task isn't confirmed stopped until a retried stop succeeds",
    () =>
      Effect.gen(function* () {
        const approved = yield* Ref.make<ReadonlyArray<RecordedApproval>>([]);
        const moved = yield* Ref.make<ItemLabelMutation | null>(null);
        const reads = yield* Ref.make(0);
        const revision = yield* Ref.make(Option.some(ProjectionRevision.make(1)));
        const local = WorkerName.make("local");
        const original = snapshot.attempts[0];
        assert(original !== undefined);
        const canceled = RunSnapshot.make({
          ...snapshot,
          run: Run.make({
            ...snapshot.run,
            state: RunState.cancelByOperator(RunState.Running.make()),
          }),
          attempts: [Attempt.make({ ...original, outcome: Option.some(AttemptCanceled.make()) })],
        });
        const stops = yield* Ref.make([
          UnconfirmedStop.make({
            attemptId,
            runId,
            loop: snapshot.run.loop,
            itemKey: snapshot.itemKey,
            worker: local,
            reason: "cancel",
          }),
        ]);
        yield* Effect.gen(function* () {
          const operator = yield* Operator;

          const unconfirmedNeeds = Effect.map(operator.overview, ({ needsYou }) =>
            needsYou.filter((need) => need._tag === "UnconfirmedStopNeed"),
          );
          const needs = yield* unconfirmedNeeds;
          assert.deepStrictEqual(
            needs.map(({ id, repository, runId, loop, attemptNumber, worker }) => [
              id,
              repository,
              runId,
              loop,
              attemptNumber,
              worker,
            ]),
            [[`unconfirmed-stop:${attemptId}`, repository, runId, loopName, 1, local]],
          );
          const encoded = yield* Schema.encodeUnknownEffect(ReadyOverview)(
            ReadyOverview.make({ projects: [], loops: [], needsYou: needs, webPages: "all" }),
          );
          const decodedValue35 = yield* Schema.decodeEffect(ReadyOverview)(encoded);
          assert.deepStrictEqual(decodedValue35.needsYou, needs);
          // The stop succeeds without a write to the runtime store; the overview must not answer
          // from its cache.
          yield* Ref.set(stops, []);
          const unconfirmedAttention = yield* unconfirmedNeeds;
          assert.deepStrictEqual(unconfirmedAttention, []);
        }).pipe(
          Effect.provide(
            testLayer(
              approved,
              moved,
              reads,
              revision,
              canceled,
              noCycleBudgets,
              undefined,
              undefined,
              undefined,
              undefined,
              Ref.get(stops),
            ).pipe(Layer.provide(fixtureCurrentInstance)),
          ),
        );
      }),
  );

  it.effect(
    "shows on an open Run's detail the unconfirmed stop that keeps it from starting an Attempt",
    () =>
      Effect.gen(function* () {
        const approved = yield* Ref.make<ReadonlyArray<RecordedApproval>>([]);
        const moved = yield* Ref.make<ItemLabelMutation | null>(null);
        const reads = yield* Ref.make(0);
        const revision = yield* Ref.make(Option.some(ProjectionRevision.make(1)));
        const local = WorkerName.make("local");
        const original = snapshot.attempts[0];
        assert(original !== undefined);
        // The failed Attempt's retry waits for its parent task's stop.
        const retrying = RunSnapshot.make({
          ...snapshot,
          run: Run.make({ ...snapshot.run, state: RunState.Running.make() }),
          attempts: [
            Attempt.make({
              ...original,
              outcome: Option.some(
                AttemptFailed.make({
                  failure: InfraFailure.make({ message: "Lost the parent task", cause: "offline" }),
                }),
              ),
            }),
          ],
        });
        const stops = yield* Ref.make([
          UnconfirmedStop.make({
            attemptId,
            runId,
            loop: snapshot.run.loop,
            itemKey: snapshot.itemKey,
            worker: local,
            reason: "failed",
          }),
        ]);
        yield* Effect.gen(function* () {
          const operator = yield* Operator;

          const shown = Effect.map(
            operator.detail(runId),
            ({ unconfirmedStop }) => unconfirmedStop,
          );
          const visibleAttention = yield* shown;
          assert.deepStrictEqual(
            visibleAttention,
            UnconfirmedStopView.make({ runId, attemptNumber: original.number, worker: local }),
          );
          yield* Ref.set(stops, []);
          const currentVisibleAttention = yield* shown;
          assert.strictEqual(currentVisibleAttention, null);
        }).pipe(
          Effect.provide(
            testLayer(
              approved,
              moved,
              reads,
              revision,
              retrying,
              noCycleBudgets,
              undefined,
              undefined,
              undefined,
              undefined,
              Ref.get(stops),
            ).pipe(Layer.provide(fixtureCurrentInstance)),
          ),
        );
      }),
  );

  it.effect.each([InfraFailure, DefectFailure])(
    "removes original causes from operator failure schemas: %s",
    (Failure) =>
      Effect.gen(function* () {
        const secret = "token=super-secret";
        const view = failureView(
          Failure.make({
            message: "The worker connection failed",
            cause: new Error(secret),
          }),
        );
        const encoded = yield* Schema.encodeUnknownEffect(FailureView)(view);
        const json = jsonKey(encoded);

        assert.deepStrictEqual(encoded, {
          _tag: Failure === InfraFailure ? "InfraFailure" : "DefectFailure",
          message: "The worker connection failed",
        });
        assert.strictEqual(json.includes("cause"), false);
        assert.strictEqual(json.includes(secret), false);
      }),
  );
});

it.effect(
  "refreshes upgrade waits on cached runs and clears deferred attention when canceled",
  () =>
    Effect.gen(function* () {
      const approved = yield* Ref.make<ReadonlyArray<RecordedApproval>>([]);
      const moved = yield* Ref.make<ItemLabelMutation | null>(null);
      const reads = yield* Ref.make(0);
      const revision = yield* Ref.make(Option.some(ProjectionRevision.make(1)));
      const drain = yield* Ref.make(Option.none<UpgradeDrain>());
      const current = RunSnapshot.make({
        ...snapshot,
        run: Run.make({ ...snapshot.run, state: RunState.Queued.make() }),
        attempts: [],
      });
      yield* Effect.gen(function* () {
        const operator = yield* Operator;

        const wait = UpgradeWait.make({
          target: ReleaseVersion.make("1.2.3"),
          since: yield* DateTime.now,
        });

        const runWaits = Effect.map(operator.overview, (view) =>
          view.projects.flatMap(({ runs }) =>
            (runs ?? [])
              .filter(({ id }) => id === current.run.id)
              .map(({ upgradeWait }) => upgradeWait),
          ),
        );

        assert((yield* runWaits).every((value) => value === null));
        yield* Ref.set(drain, Option.some(UpgradeDrain.make({ wait, runIds: [current.run.id] })));
        const upgradeWaits = yield* runWaits;
        assert.deepStrictEqual(upgradeWaits, [wait]);

        const decodedValue38 = yield* operator.detail(current.run.id);
        assert.deepStrictEqual(decodedValue38.run.upgradeWait, wait);

        const desk = yield* operator.desk;
        assert(desk.workers.every(({ upgradeWait }) => upgradeWait?.target === wait.target));
        assert(
          desk.notMoving.some(
            ({ reason }) => reason._tag === "WaitingForUpgrade" && reason.run.id === current.run.id,
          ),
        );
        yield* TestClock.adjust("599 seconds");
        const decodedValue39 = yield* operator.overview;
        assert(!decodedValue39.needsYou.some(({ _tag }) => _tag === "UpgradeDrainNeed"));
        yield* TestClock.adjust("1 second");

        const decodedValue40 = yield* operator.overview;
        const warning = decodedValue40.needsYou.find(({ _tag }) => _tag === "UpgradeDrainNeed");
        assert(warning?._tag === "UpgradeDrainNeed");
        assert.strictEqual(warning.deferredRuns, 1);

        yield* operator.dismissNeed(attentionKey(warning));

        const decodedValue41 = yield* operator.overview;
        assert(decodedValue41.dismissedNeeds.some(({ _tag }) => _tag === "UpgradeDrainNeed"));
        yield* Ref.set(drain, Option.none());

        assert((yield* runWaits).every((value) => value === null));

        const decodedValue43 = yield* operator.detail(current.run.id);
        assert.strictEqual(decodedValue43.run.upgradeWait, null);

        const canceled = yield* operator.overview;
        assert(
          ![...canceled.needsYou, ...canceled.dismissedNeeds].some(
            ({ _tag }) => _tag === "UpgradeDrainNeed",
          ),
        );
      }).pipe(
        Effect.provide(
          testLayer(
            approved,
            moved,
            reads,
            revision,
            current,
            undefined,
            undefined,
            [],
            [],
            [],
            undefined,
            {},
            undefined,
            Ref.get(drain),
          ).pipe(Layer.provide(fixtureCurrentInstance)),
        ),
      );
    }),
);

it.effect(
  "shows one entry per capacity group and the group's next try on the Runs that wait for it",
  () =>
    Effect.gen(function* () {
      const approved = yield* Ref.make<ReadonlyArray<RecordedApproval>>([]);
      const moved = yield* Ref.make<ItemLabelMutation | null>(null);
      const reads = yield* Ref.make(0);
      const revision = yield* Ref.make(Option.some(ProjectionRevision.make(1)));
      const waits = yield* Ref.make<ReadonlyArray<CapacityWait>>([]);
      const refusedAt = yield* DateTime.now;
      const [original] = snapshot.attempts;
      assert(original !== undefined);
      // Four refusals in a row, so the Run's own backoff is 60 minutes.
      const current = RunSnapshot.make({
        ...snapshot,
        run: Run.make({ ...snapshot.run, state: RunState.Running.make() }),
        attempts: [1, 2, 3, 4].map((number) =>
          Attempt.make({
            ...original,
            id: AttemptId.make(`refused-${number}`),
            number: AttemptNumber.make(number),
            outcome: Option.some(
              AttemptFailed.make({
                failure: ProviderCapacityFailure.make({ message: "You've hit your limit" }),
              }),
            ),
            endedAt: Option.some(refusedAt),
          }),
        ),
      });
      yield* Effect.gen(function* () {
        const operator = yield* Operator;
        const retries = Effect.map(operator.overview, (view) =>
          view.projects.flatMap(({ runs }) =>
            (runs ?? [])
              .filter(({ id }) => id === current.run.id)
              .map(({ providerRetry, can }) => ({
                retryAt: Option.map(Option.fromNullishOr(providerRetry), ({ retryAt }) =>
                  DateTime.toEpochMillis(retryAt),
                ),
                retries: can.retry.allowed,
              })),
          ),
        );
        const backoff = DateTime.toEpochMillis(DateTime.add(refusedAt, { minutes: 60 }));
        const own = yield* retries;
        assert.deepStrictEqual(own, [{ retryAt: Option.some(backoff), retries: true }]);

        const waitUntil = (nextTryAt: DateTime.Utc, refusals: number) =>
          Ref.set(waits, [
            CapacityWait.make({
              group: CapacityGroup.make({
                harness: brain.harness,
                model: brain.model,
                holder: WorkerCredentialHolder.make({ worker: WorkerName.make("local") }),
              }),
              message: "You've hit your limit",
              since: refusedAt,
              refusals,
              nextTryAt,
              probes: [],
              runIds: [current.run.id],
            }),
          ]);
        // The provider answered in the group after the Run's first three refusals, so the group
        // counts only the latest one and tries again before the Run's own backoff ends.
        const sooner = DateTime.add(refusedAt, { minutes: 5 });
        yield* waitUntil(sooner, 1);
        const answered = yield* retries;
        assert.deepStrictEqual(answered, [
          { retryAt: sooner.pipe(DateTime.toEpochMillis, Option.some), retries: true },
        ]);

        // Other Runs' refusals lengthened the group's wait past the Run's own backoff.
        const nextTryAt = DateTime.add(refusedAt, { minutes: 90 });
        yield* waitUntil(nextTryAt, 5);
        const grouped = yield* retries;
        assert.deepStrictEqual(grouped, [
          { retryAt: nextTryAt.pipe(DateTime.toEpochMillis, Option.some), retries: true },
        ]);
        const view = yield* operator.overview;
        const needs = view.needsYou.filter(({ _tag }) => _tag === "ProviderCapacityNeed");
        assert.lengthOf(needs, 1);
        const [need] = needs;
        assert(need?._tag === "ProviderCapacityNeed");
        assert.strictEqual(need.waitingRuns, 1);
        assert.strictEqual(need.nextTryAt, DateTime.formatIso(nextTryAt));
        assert(!view.needsYou.some(({ _tag }) => _tag === "RunFailureNeed"));
      }).pipe(
        Effect.provide(
          testLayer(
            approved,
            moved,
            reads,
            revision,
            current,
            undefined,
            undefined,
            [],
            [],
            [],
            undefined,
            {},
            undefined,
            undefined,
            undefined,
            Ref.get(waits),
          ).pipe(Layer.provide(fixtureCurrentInstance)),
        ),
      );
    }),
);

it.effect(
  "counts a Run's refusals on every Worker behind the Gateway that holds the credential in its next try",
  () =>
    Effect.gen(function* () {
      const behindGateway = (name: string) =>
        ({
          name,
          kind: "ssh",
          destination: `usine@${name}`,
          root: "/srv/usine",
          gateway: {
            domain: "gw.test",
            destination: "usine-gateway",
            admin_token_env: "GATEWAY_TOKEN",
            llm_providers: ["openai-responses"],
          },
        }) as const;
      const { workers } = yield* Schema.decodeEffect(UsineConfig)({
        version: 1,
        repos: [],
        workers: [behindGateway("east"), behindGateway("west")],
      });
      const refusedAt = yield* DateTime.now;
      const [original] = snapshot.attempts;
      assert(original !== undefined);
      // Four refusals in a row that alternate between the two Workers, and the engine lists no
      // wait for the Run.
      const current = RunSnapshot.make({
        ...snapshot,
        run: Run.make({ ...snapshot.run, state: RunState.Running.make() }),
        attempts: [1, 2, 3, 4].map((number) =>
          Attempt.make({
            ...original,
            id: AttemptId.make(`refused-${number}`),
            number: AttemptNumber.make(number),
            worker: WorkerName.make(number % 2 === 1 ? "east" : "west"),
            outcome: Option.some(
              AttemptFailed.make({
                failure: ProviderCapacityFailure.make({ message: "You've hit your limit" }),
              }),
            ),
            endedAt: Option.some(refusedAt),
          }),
        ),
      });
      const retryAt = (workers: Parameters<typeof runView>[2]) =>
        Option.map(
          Option.fromNullishOr(runView(current, new Set(), workers).providerRetry),
          ({ retryAt }) => DateTime.toEpochMillis(retryAt),
        );
      const after = (minutes: number) =>
        refusedAt.pipe(DateTime.add({ minutes }), DateTime.toEpochMillis, Option.some);
      // The Gateway's group counts all four refusals.
      assert.deepStrictEqual(retryAt(declaredWorkers(workers)), after(60));
      // Undeclared Workers hold their own credentials, so the group counts the two on `west`.
      assert.deepStrictEqual(retryAt(declaredWorkers([])), after(15));
    }),
);

it.effect("shows the group's next try on a Run that waits for it without an Attempt", () =>
  Effect.gen(function* () {
    const approved = yield* Ref.make<ReadonlyArray<RecordedApproval>>([]);
    const moved = yield* Ref.make<ItemLabelMutation | null>(null);
    const reads = yield* Ref.make(0);
    const revision = yield* Ref.make(Option.some(ProjectionRevision.make(1)));
    const refusedAt = yield* DateTime.now;
    const nextTryAt = DateTime.add(refusedAt, { minutes: 5 });
    // The Run was submitted after another Run's refusal, so its first claim made it wait.
    const current = RunSnapshot.make({
      ...snapshot,
      run: Run.make({ ...snapshot.run, state: RunState.Pending.make() }),
      attempts: [],
    });
    const wait = CapacityWait.make({
      group: CapacityGroup.make({
        harness: brain.harness,
        model: brain.model,
        holder: WorkerCredentialHolder.make({ worker: WorkerName.make("local") }),
      }),
      message: "You've hit your limit",
      since: refusedAt,
      refusals: 1,
      nextTryAt,
      probes: [],
      runIds: [current.run.id],
    });
    yield* Effect.gen(function* () {
      const operator = yield* Operator;
      const view = yield* operator.overview;
      const runs = view.projects.flatMap(({ runs }) =>
        (runs ?? []).filter(({ id }) => id === current.run.id),
      );
      assert.deepStrictEqual(
        runs.map(({ providerRetry, can }) => ({
          nextAttempt: providerRetry?.nextAttempt,
          retryAt: Option.map(Option.fromNullishOr(providerRetry), ({ retryAt }) =>
            DateTime.toEpochMillis(retryAt),
          ),
          message: providerRetry?.message,
          retries: can.retry.allowed,
        })),
        [
          {
            nextAttempt: AttemptNumber.make(1),
            retryAt: nextTryAt.pipe(DateTime.toEpochMillis, Option.some),
            message: "You've hit your limit",
            retries: true,
          },
        ],
      );
    }).pipe(
      Effect.provide(
        testLayer(
          approved,
          moved,
          reads,
          revision,
          current,
          undefined,
          undefined,
          [],
          [],
          [],
          undefined,
          {},
          undefined,
          undefined,
          undefined,
          Effect.succeed([wait]),
        ).pipe(Layer.provide(fixtureCurrentInstance)),
      ),
    );
  }),
);

it.effect(
  "shows that another Run's Attempt tests the group, and no wait on a closed Run that the engine still lists",
  () =>
    Effect.gen(function* () {
      const refusedAt = yield* DateTime.now;
      const waiting = RunSnapshot.make({
        ...snapshot,
        run: Run.make({ ...snapshot.run, state: RunState.Pending.make() }),
        attempts: [],
      });
      const view = (current: RunSnapshot, probes: ReadonlyArray<RunId>) => {
        const wait = CapacityWait.make({
          group: CapacityGroup.make({
            harness: brain.harness,
            model: brain.model,
            holder: WorkerCredentialHolder.make({ worker: WorkerName.make("local") }),
          }),
          message: "You've hit your limit",
          since: refusedAt,
          refusals: 1,
          nextTryAt: DateTime.add(refusedAt, { minutes: 5 }),
          probes,
          runIds: [current.run.id],
        });
        const { providerRetry, can } = runView(current, new Set(), declaredWorkers([]), new Map(), {
          upgrade: null,
          capacity: [wait],
        });
        return { tested: providerRetry?.testedByAnotherRun ?? null, retries: can.retry.allowed };
      };
      assert.deepStrictEqual(view(waiting, [RunId.make("other-run")]), {
        tested: true,
        retries: true,
      });
      // The Run that the engine elected to test the group is listed until its Attempt starts.
      assert.deepStrictEqual(view(waiting, [waiting.run.id]), { tested: false, retries: true });
      // The engine's list of waiting Runs can lag behind a Run that closed.
      const succeeded = RunSnapshot.make({
        ...waiting,
        run: Run.make({ ...waiting.run, state: RunState.Succeeded.make() }),
      });
      assert.deepStrictEqual(view(succeeded, []), { tested: null, retries: false });
    }),
);

it.effect("filters cached project lists by the caller's project bindings", () =>
  Effect.gen(function* () {
    const fixtureInstance = yield* instance;
    const approved = yield* Ref.make<ReadonlyArray<RecordedApproval>>([]);
    const moved = yield* Ref.make<ItemLabelMutation | null>(null);
    const reads = yield* Ref.make(0);
    const revision = yield* Ref.make(Option.some(ProjectionRevision.make(1)));
    const alphaLoop = LoopName.make("alpha/review");
    const betaLoop = LoopName.make("beta/review");
    const decodedValue44 = yield* Schema.decodeEffect(UsineConfig)({
      version: 2,
      repos: [{ name: repository }, { name: "acme/hidden" }],
      projects: [
        { id: "alpha", name: "Alpha", repositories: [repository] },
        { id: "beta", name: "Beta", repositories: ["acme/hidden"] },
      ],
      bindings: [
        {
          name: "beta-reader",
          member: 2,
          role: "viewer",
          scope: { _tag: "Project", project: "beta" },
        },
      ],
    });
    const loaded = LoadedInstance.make({
      ...fixtureInstance,
      config: decodedValue44,
      loops: [
        LoopFile.make({ ...loop, name: alphaLoop }),
        LoopFile.make({ ...loop, name: betaLoop }),
      ],
    });
    const grants = RoleBinding.make({
      name: "alpha-operator",
      member: GitHubUserId.make(1),
      role: "operator",
      scope: ProjectScope.make({ project: ProjectId.make("alpha") }),
    }).permissions;
    yield* Effect.gen(function* () {
      const operator = yield* Operator;

      assert.lengthOf((yield* operator.overview).projects, 2);
      const scoped = yield* operator.overview.pipe(
        Effect.provideService(RequestPermissions, grants),
      );
      assert.deepEqual(
        scoped.projects.map(({ repository }) => repository),
        [repository],
      );
      assert.deepEqual(
        scoped.loops.map(({ name }) => name),
        [alphaLoop],
      );

      assert.lengthOf(
        (yield* operator.overview.pipe(
          Effect.provideService(RequestPermissions, administratorPermissions),
        )).projects,
        2,
      );
    }).pipe(
      Effect.provide(
        testLayer(approved, moved, reads, revision).pipe(Layer.provide(fixedInstanceLayer(loaded))),
      ),
    );
  }),
);

describe("The board's pull-request cards", () => {
  it.effect("are read without a merge check and carry only move", () =>
    Effect.gen(function* () {
      const approved = yield* Ref.make<ReadonlyArray<RecordedApproval>>([]);
      const moved = yield* Ref.make<ItemLabelMutation | null>(null);
      const reads = yield* Ref.make(0);
      const revision = yield* Ref.make(Option.some(ProjectionRevision.make(1)));
      const gitHubRequests: Array<string> = [];
      const recordingGitHub = Layer.succeed(GitHubMerges)({
        candidate: (_repository, number) =>
          Effect.sync(() => gitHubRequests.push(`candidate ${number}`)).pipe(
            Effect.andThen(Effect.die("the board reads no merge state")),
          ),
        merge: (_repository, number) =>
          Effect.sync(() => gitHubRequests.push(`merge ${number}`)).pipe(
            Effect.andThen(Effect.die("the board merges nothing")),
          ),
        deleteBranch: (_repository, branch) =>
          Effect.sync(() => gitHubRequests.push(`delete ${branch}`)).pipe(
            Effect.andThen(Effect.die("the board deletes no branch")),
          ),
      });
      const openPullRequest = ItemProjection.make({
        itemKey: ItemKey.make(`github:${repository}:42`),
        repository: Option.some(repository),
        source: PluginName.make("github"),
        stream: StreamName.make("github.pr"),
        ordinal: GitHubItemNumber.make(42),
        contentHash: ItemContentHash.make("pr-42"),
        payload: {
          number: 42,
          title: "Build the Board",
          body: "",
          url: `https://github.com/${repository}/pull/42`,
          state: "OPEN",
          isDraft: false,
          merged: false,
          createdAt: "2026-08-31T10:00:00Z",
          updatedAt: "2026-08-31T12:00:00Z",
          mergedAt: null,
          author: { login: "usine-bot" },
          baseRefName: "main",
          headRefName: "fix/42",
          headRefOid: "a".repeat(40),
          additions: 1,
          deletions: 1,
          changedFiles: 1,
          reviewDecision: null,
          mergeable: "MERGEABLE",
          mergeStateStatus: "CLEAN",
          statusCheckRollup: null,
          labels: { totalCount: 0, nodes: [] },
          reviewRequests: { totalCount: 0, nodes: [] },
          reviews: { totalCount: 0, nodes: [] },
          reviewThreads: { totalCount: 0, nodes: [] },
          comments: { totalCount: 0, nodes: [] },
          closingIssuesReferences: { totalCount: 0, nodes: [] },
        },
      });
      yield* Effect.gen(function* () {
        const operator = yield* Operator;
        const overview = yield* operator.overview;
        const cards = (overview.projects[0]?.board.lanes ?? []).flatMap(({ items }) => items);
        const card = cards.find(({ number }) => number === 42);
        assert(card !== undefined, "the pull request has no card");
        assert.strictEqual(card.kind, "pr");
        for (const { can } of cards) assert.deepStrictEqual(Object.keys(can), ["move"]);
        assert.deepStrictEqual(gitHubRequests, []);
      }).pipe(
        Effect.provide(
          testLayer(
            approved,
            moved,
            reads,
            revision,
            snapshot,
            noCycleBudgets,
            undefined,
            [],
            [],
            [],
            Effect.succeed([]),
            {},
            WorkerStatus.idle,
            Effect.succeedNone,
            new Map(),
            Effect.succeed([]),
            noEffectApplications,
            testAppLayer,
            Layer.merge(recordingGitHub, noMergeRecords),
            undefined,
            [openPullRequest],
          ).pipe(Layer.provide(fixtureCurrentInstance)),
        ),
      );
    }),
  );
});

describe("what a member can do with a run", () => {
  /** The fixture's waiting run, as the operator reads it, in project alpha. */
  const waitingRun = runView(snapshot, new Set(), declaredWorkers([]));
  const alpha = ProjectScope.make({ project: ProjectId.make("alpha") });
  /** Grants of `permissions` on project alpha only; `permits` doesn't rank permissions. */
  const grantsOf = (...permissions: ReadonlyArray<"read" | "operate" | "maintain">) =>
    permissions.map((permission) => PermissionGrant.make({ permission, scope: alpha }));
  const waitingSummary = RunSummaryView.make({
    ...waitingRun,
    attempts: waitingRun.attempts.map((attempt) => AttemptSummaryView.make(attempt)),
  });
  /** Returns the waiting run with its `can` for `viewer`. */
  const personalRun = (viewer: Viewer): RunSummaryView => {
    const [run] = personalRuns(viewer, [waitingSummary]);
    assert(run !== undefined);
    return run;
  };

  it.effect("`maintain` on project A gives no `can.cancel` on A's runs", () =>
    Effect.gen(function* () {
      const instance = yield* projectLoopsInstance;
      assert.isTrue(waitingRun.can.cancel.allowed);
      const viewer = (grants: ReadonlyArray<PermissionGrant>) => ({
        grants,
        admits: () => true,
        lists: () => true,
        member: true,
        instance,
        pluginOperations: new Map(),
      });
      const maintained = personalRun(viewer(grantsOf("read", "maintain")));
      assert.deepStrictEqual(maintained.can.cancel, {
        allowed: false,
        reason: Message.make({
          code: MessageCode.make("access.denied"),
          data: {
            reason: "permission",
            permission: "operate",
            operation: "operator.cancel",
            scope: "project",
            project: "alpha",
          },
          message: "You need the operate permission on alpha to call operator.cancel.",
        }),
      });
      assert.instanceOf(maintained, RunSummaryView);
      const operated = personalRun(viewer(grantsOf("read", "operate")));
      assert.deepStrictEqual(operated.can.cancel, { allowed: true });
      assert.deepStrictEqual(operated.can.approve, { allowed: true });
      // The permission comes before the state: a closed run names the missing permission.
      assert(!maintained.can.runAgain.allowed);
      assert.strictEqual(maintained.can.runAgain.reason.code, "access.denied");
    }),
  );

  it.effect("refuses cancel with access.denied on the next read after a member loses operate", () =>
    Effect.gen(function* () {
      const approved = yield* Ref.make<ReadonlyArray<RecordedApproval>>([]);
      const moved = yield* Ref.make<ItemLabelMutation | null>(null);
      const reads = yield* Ref.make(0);
      const revision = yield* Ref.make(Option.some(ProjectionRevision.make(1)));
      const instance = yield* projectLoopsInstance;
      yield* Effect.gen(function* () {
        const operator = yield* Operator;
        const read = (grants: ReadonlyArray<PermissionGrant>) =>
          operator
            .viewer({ admits: () => true, lists: () => true, member: true })
            .pipe(Effect.map(personalRun), Effect.provideService(RequestPermissions, grants));
        const bound = yield* read(grantsOf("read", "operate"));
        assert.deepStrictEqual(bound.can.cancel, { allowed: true });
        // The operator binding is removed; a viewer binding stays.
        const unbound = yield* read(grantsOf("read"));
        assert(!unbound.can.cancel.allowed);
        assert.strictEqual(unbound.can.cancel.reason.code, "access.denied");
      }).pipe(
        Effect.provide(
          testLayer(approved, moved, reads, revision).pipe(
            Layer.provide(fixedInstanceLayer(instance)),
          ),
        ),
      );
    }),
  );

  it("refuses `approve` with the run's state", () => {
    const running = runStateCan({
      state: RunState.Running.make(),
      unresolved: false,
      waitingForCapacity: false,
    });
    assert.deepStrictEqual(running.approve, {
      allowed: false,
      reason: Message.make({
        code: MessageCode.make("run.not_waiting"),
        data: { state: "Running" },
        message: "This run isn't waiting for approval.",
      }),
    });
    assert.deepStrictEqual(running.cancel, { allowed: true });
  });

  it.effect("refuses a token whose operation ceiling leaves the operation out", () =>
    Effect.gen(function* () {
      const instance = yield* projectLoopsInstance;
      const run = personalRun({
        grants: grantsOf("read", "operate"),
        admits: (id) => id !== "operator.cancel",
        lists: () => true,
        member: true,
        instance,
        pluginOperations: new Map(),
      });
      assert(!run.can.cancel.allowed);
      assert.strictEqual(run.can.cancel.reason.message, "This token can't call operator.cancel.");
      assert.deepStrictEqual(run.can.approve, { allowed: true });
    }),
  );
});

// Loops in two Projects: `deploy` and `triage` are unique short names, and `review` is ambiguous.
const projectLoopsInstance = Effect.gen(function* () {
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

const alphaOperator = RoleBinding.make({
  name: "alpha-operator",
  member: GitHubUserId.make(1),
  role: "operator",
  scope: ProjectScope.make({ project: ProjectId.make("alpha") }),
}).permissions;

it.effect("resolves a short Loop name before checking the permission on its Project", () =>
  Effect.gen(function* () {
    const approved = yield* Ref.make<ReadonlyArray<RecordedApproval>>([]);
    const moved = yield* Ref.make<ItemLabelMutation | null>(null);
    const reads = yield* Ref.make(0);
    const revision = yield* Ref.make(Option.some(ProjectionRevision.make(1)));
    const loaded = yield* projectLoopsInstance;
    yield* Effect.gen(function* () {
      const operator = yield* Operator;
      const outcome = (
        action: (loop: LoopName) => ReturnType<Operator["Service"]["pause"]>,
        loop: string,
      ) =>
        action(LoopName.make(loop)).pipe(
          Effect.provideService(RequestPermissions, alphaOperator),
          Effect.match({ onFailure: ({ _tag }) => _tag, onSuccess: () => "Allowed" }),
        );
      for (const action of [operator.pause, operator.unpause]) {
        const outcomes = yield* Effect.forEach(
          ["triage", "alpha/review", "review", "missing"],
          (loop) => outcome(action, loop),
        );
        // `triage` is unique, so it names `beta/triage`, which the binding can't operate. `review`
        // is ambiguous, so it's refused before any permission check.
        assert.deepStrictEqual(outcomes, [
          "AccessDenied",
          "Allowed",
          "LoopNotFoundError",
          "LoopNotFoundError",
        ]);
        const state = yield* action(LoopName.make("deploy")).pipe(
          Effect.provideService(RequestPermissions, alphaOperator),
        );
        assert.strictEqual(state.loop, "alpha/deploy");
      }
    }).pipe(
      Effect.provide(
        testLayer(approved, moved, reads, revision).pipe(Layer.provide(fixedInstanceLayer(loaded))),
      ),
    );
  }),
);

it.live("admits the queued CI fixes after unpausing a Loop without waiting for them", () =>
  Effect.gen(function* () {
    const approved = yield* Ref.make<ReadonlyArray<RecordedApproval>>([]);
    const moved = yield* Ref.make<ItemLabelMutation | null>(null);
    const reads = yield* Ref.make(0);
    const revision = yield* Ref.make(Option.some(ProjectionRevision.make(1)));
    const admitting = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      const operator = yield* Operator;

      const state = yield* operator.unpause(loopName).pipe(
        Effect.timeoutOrElse({
          duration: "2 seconds",
          orElse: () => Effect.die("unpause waited for the CI fix admission"),
        }),
      );

      assert.isFalse(state.paused);
      yield* Deferred.await(admitting).pipe(
        Effect.timeoutOrElse({
          duration: "5 seconds",
          orElse: () => Effect.die("unpause did not admit the queued CI fixes"),
        }),
      );
    }).pipe(
      Effect.provide(
        testLayer(approved, moved, reads, revision, snapshot, noCycleBudgets, {
          retry: () => Effect.void,
          intervene: () => Effect.void,
          runAgain: () => Effect.die("unused"),
          // Holds like a stalled GitHub recheck.
          admitCiFixes: Deferred.succeed(admitting, undefined).pipe(Effect.andThen(Effect.never)),
        }).pipe(Layer.provide(fixtureCurrentInstance)),
      ),
    );
  }),
);

/** The fixture run's repository in project `owner`, or in no project. */
const repositoryOwnedBy = (owner: "alpha" | "beta" | "removed", loops: ReadonlyArray<LoopFile>) =>
  Effect.gen(function* () {
    return LoadedInstance.make({
      ...(yield* instance),
      config: yield* Schema.decodeEffect(UsineConfig)({
        version: 2,
        repos: [{ name: repository }, { name: "acme/alpha" }, { name: "acme/beta" }],
        projects: [
          {
            id: "alpha",
            name: "Alpha",
            repositories: owner === "alpha" ? [repository, "acme/alpha"] : ["acme/alpha"],
          },
          {
            id: "beta",
            name: "Beta",
            repositories: owner === "beta" ? [repository, "acme/beta"] : ["acme/beta"],
          },
        ],
      }),
      loops,
    });
  });

const projectBinding = (project: "alpha" | "beta", role: "operator" | "viewer" = "operator") =>
  RoleBinding.make({
    name: `${project}-${role}`,
    member: GitHubUserId.make(1),
    role,
    scope: ProjectScope.make({ project: ProjectId.make(project) }),
  }).permissions;

it.effect(
  "carries settings.web_pages on the overview for every member and refreshes it after a settings change",
  () =>
    Effect.gen(function* () {
      const approved = yield* Ref.make<ReadonlyArray<RecordedApproval>>([]);
      const moved = yield* Ref.make<ItemLabelMutation | null>(null);
      const reads = yield* Ref.make(0);
      const revision = yield* Ref.make(Option.some(ProjectionRevision.make(1)));
      const withPages = (webPages: "all" | "essential") =>
        Effect.gen(function* () {
          const owned = yield* repositoryOwnedBy("alpha", [
            LoopFile.make({ ...loop, name: LoopName.make("alpha/review") }),
          ]);
          return LoadedInstance.make({
            ...owned,
            config: UsineConfig.make({
              ...owned.config,
              settings: Settings.make({ ...owned.config.settings, webPages }),
            }),
          });
        });
      const currentInstance = yield* Effect.flatMap(withPages("essential"), Ref.make);
      yield* Effect.gen(function* () {
        const operator = yield* Operator;
        const pages = Effect.forEach(
          [administratorPermissions, projectBinding("alpha", "viewer")],
          (grants) =>
            operator.overview.pipe(
              Effect.provideService(RequestPermissions, grants),
              Effect.map(({ webPages }) => webPages),
            ),
        );
        const essential = yield* pages;
        assert.deepStrictEqual(essential, ["essential", "essential"]);
        // A settings-only revision leaves the projection revision as it is.
        const all = yield* withPages("all");
        yield* Ref.set(currentInstance, all);
        const refreshed = yield* pages;
        assert.deepStrictEqual(refreshed, ["all", "all"]);
      }).pipe(
        Effect.provide(
          testLayer(approved, moved, reads, revision).pipe(
            Layer.provide(settableInstanceLayer(currentInstance)),
          ),
        ),
      );
    }),
);

it.effect("authorizes historical run reads by current repository ownership", () =>
  Effect.gen(function* () {
    const approved = yield* Ref.make<ReadonlyArray<RecordedApproval>>([]);
    const moved = yield* Ref.make<ItemLabelMutation | null>(null);
    const reads = yield* Ref.make(0);
    const revision = yield* Ref.make(Option.some(ProjectionRevision.make(1)));
    const historical = RunSnapshot.make({
      ...snapshot,
      run: Run.make({ ...snapshot.run, loop: LoopName.make("alpha/review") }),
    });
    const loops = [LoopFile.make({ ...loop, name: historical.run.loop })];
    const currentInstance = yield* Effect.flatMap(repositoryOwnedBy("alpha", loops), Ref.make);
    yield* Effect.gen(function* () {
      const operator = yield* Operator;
      for (const owner of ["alpha", "beta", "removed"] as const) {
        yield* Effect.flatMap(repositoryOwnedBy(owner, loops), (current) =>
          Ref.set(currentInstance, current),
        );
        for (const project of ["alpha", "beta"] as const) {
          const read = operator
            .detail(runId)
            .pipe(Effect.provideService(RequestPermissions, projectBinding(project)));
          if (owner === project) yield* read;
          else assert.equal((yield* Effect.flip(read))._tag, "AccessDenied");
        }
      }
    }).pipe(
      Effect.provide(
        testLayer(approved, moved, reads, revision, historical).pipe(
          Layer.provide(settableInstanceLayer(currentInstance)),
        ),
      ),
    );
  }),
);

describe("GitHub access in Needs attention", () => {
  const incident = ownedByOtherAccount(repository);
  const sibling = RepositoryName.make("basaltbytes/sibling");
  const pollFailure = (on: RepositoryName, errorTag: string, status?: number) => {
    if (status === undefined)
      return pollFailed({
        repository: on,
        errorTag,
        message: "Loop review-issue failed on issue #31",
      });
    return pollFailed({
      repository: on,
      errorTag,
      message: `list-repository-labels: GitHub returned HTTP status ${status}`,
      status,
    });
  };
  const finding = (status: number) =>
    labelNotCreated({
      repository,
      label: GitHubLabelName.make(status === 404 ? "ready-for-review" : "bug"),
      errorTag: "GitHubApiError",
      message: `GitHub returned HTTP status ${status}`,
      status,
    });
  const cycle = (
    failures: ReadonlyArray<GitHubPollFailure>,
    findings: ReadonlyArray<GitHubLabelFinding> = [finding(404)],
  ) =>
    pollCycle({
      failures,
      preflightFindings: findings,
    });
  /** `repository` in project alpha and `sibling` in project beta. */
  const twoProjects = Effect.gen(function* () {
    const fixtureInstance = yield* instance;
    const config = yield* Schema.decodeEffect(UsineConfig)({
      version: 2,
      repos: [{ name: repository }, { name: sibling }],
      projects: [
        { id: "alpha", name: "Alpha", repositories: [repository] },
        { id: "beta", name: "Beta", repositories: [sibling] },
      ],
    });
    return LoadedInstance.make({ ...fixtureInstance, config, loops: [] });
  });
  /**
   * Reads the overview with the access check `access` and the poll cycle `poll`, as `grants`
   * when given, else as an instance admin.
   */
  const overviewWith = (
    access: Layer.Layer<GitHubAccess>,
    poll: GitHubCycle,
    grants?: ReadonlyArray<PermissionGrant>,
    token: Option.Option<TokenUnavailability> = Option.none(),
  ) =>
    Effect.gen(function* () {
      const approved = yield* Ref.make<ReadonlyArray<RecordedApproval>>([]);
      const moved = yield* Ref.make<ItemLabelMutation | null>(null);
      const reads = yield* Ref.make(0);
      const revision = yield* Ref.make(Option.some(ProjectionRevision.make(1)));
      const loaded = yield* twoProjects;
      const read = Effect.flatMap(Operator, (operator) => operator.overview);
      return yield* (
        grants === undefined ? read : read.pipe(Effect.provideService(RequestPermissions, grants))
      ).pipe(
        Effect.provide(
          testLayer(
            approved,
            moved,
            reads,
            revision,
            snapshot,
            noCycleBudgets,
            undefined,
            [],
            [],
            [],
            Effect.succeed([]),
            { poll: Effect.succeedSome(poll), token: Effect.succeed(token) },
          ).pipe(Layer.provide(fixedInstanceLayer(loaded)), Layer.provide(access)),
        ),
      );
    });
  const tags = (needs: ReadonlyArray<NeedView>) =>
    needs.flatMap((need) =>
      Match.value(need).pipe(
        Match.tag("SourceFailureNeed", ({ failure: { code, data } }) => [
          code === "github.label_not_created"
            ? `finding ${String(data["repository"])} ${String(data["status"] ?? "-")}`
            : `poll ${String(data["repository"])} ${String(data["errorTag"])} ${String(data["status"] ?? "-")}`,
        ]),
        Match.tag("GitHubAccessNeed", ({ id }) => [id]),
        Match.tag("GitHubAccessCheckFailedNeed", ({ failures }) => [`failing ${failures}`]),
        Match.tag("GitHubTokenNeed", ({ message, since }) => [`token ${since} ${message}`]),
        Match.orElse(() => []),
      ),
    );
  const alphaMember = projectBinding("alpha");

  it.effect("names the problem first and leaves out only the refusals that it explains", () =>
    Effect.gen(function* () {
      const overview = yield* overviewWith(
        fixedGitHubAccess(Option.some(accessReport([incident]))),
        cycle(
          [
            pollFailure(repository, "GitHubApiError", 404),
            pollFailure(repository, "GitHubApiError", 502),
            pollFailure(repository, "ExpressionEvaluationError"),
            pollFailure(sibling, "GitHubApiError", 404),
          ],
          [finding(404), finding(422)],
        ),
      );
      const [first] = overview.needsYou;
      assert(first?._tag === "GitHubAccessNeed");
      assert.deepStrictEqual(first.problem, accessProblemView(incident));
      assert.deepStrictEqual(tags(overview.needsYou), [
        "github-access:app-owner:basaltbytes",
        `poll ${repository} GitHubApiError 502`,
        `poll ${repository} ExpressionEvaluationError -`,
        `poll ${sibling} GitHubApiError 404`,
        `finding ${repository} 422`,
      ]);
      // The hidden refusals still mark their project.
      assert.deepStrictEqual(
        overview.projects.map(({ repository: name, status }) => [name, status]),
        [
          [repository, "needs-you"],
          [sibling, "needs-you"],
        ],
      );
    }),
  );

  it.effect(
    "leaves out every repository's refusals only for a problem that stops all requests",
    () =>
      Effect.gen(function* () {
        const failures = [
          pollFailure(repository, "GitHubApiError", 404),
          pollFailure(sibling, "InstallationDiscoveryError"),
        ];
        const blocked = yield* overviewWith(
          fixedGitHubAccess(Option.some(accessReport([suspended]))),
          cycle(failures),
        );
        assert.deepStrictEqual(tags(blocked.needsYou), ["github-access:suspended:andril-huco"]);
        assert.deepStrictEqual(
          blocked.projects.map(({ status }) => status),
          ["needs-you", "needs-you"],
        );

        const notInstalled = AppNotInstalled.make({
          app: personalApp,
          account: personalApp.owner,
          repositories: [],
        });
        const unrelated = yield* overviewWith(
          fixedGitHubAccess(Option.some(accessReport([notInstalled]))),
          cycle(failures),
        );
        assert.deepStrictEqual(tags(unrelated.needsYou), [
          "github-access:app-not-installed:andril-huco",
          `poll ${repository} GitHubApiError 404`,
          `poll ${sibling} InstallationDiscoveryError -`,
          `finding ${repository} 404`,
        ]);
      }),
  );

  it.effect("shows the failures to a member who can't see the entry that explains them", () =>
    Effect.gen(function* () {
      const failure = pollFailure(repository, "GitHubApiError", 404);
      const asMember = (problem: AccessProblem) =>
        Effect.map(
          overviewWith(
            fixedGitHubAccess(Option.some(accessReport([problem]))),
            cycle([failure], []),
            alphaMember,
          ),
          ({ needsYou }) => tags(needsYou),
        );
      // A problem of the whole instance, which only an instance admin sees.
      const instanceWide = yield* asMember(suspended);
      assert.deepStrictEqual(instanceWide, [`poll ${repository} GitHubApiError 404`]);
      // A problem that also names a repository of project beta.
      const twoProjectsProblem = AppOwnedByOtherAccount.make({
        ...incident,
        repositories: [repository, sibling],
      });
      const acrossProjects = yield* asMember(twoProjectsProblem);
      assert.deepStrictEqual(acrossProjects, [`poll ${repository} GitHubApiError 404`]);
      // A problem of project alpha only, which the member sees.
      const ownProject = yield* asMember(incident);
      assert.deepStrictEqual(ownProject, ["github-access:app-owner:basaltbytes"]);
    }),
  );

  it.effect(
    "keeps every failure before a report, after a clean report, and after a stale one",
    () =>
      Effect.gen(function* () {
        const failures = [pollFailure(repository, "GitHubApiError", 404)];
        const expected = [`poll ${repository} GitHubApiError 404`, `finding ${repository} 404`];
        for (const report of [Option.none(), Option.some(accessReport([]))]) {
          const overview = yield* overviewWith(fixedGitHubAccess(report), cycle(failures));
          assert.deepStrictEqual(tags(overview.needsYou), expected);
        }
        // Checks have failed since the report; it no longer explains anything after 5 minutes.
        yield* TestClock.adjust("5 minutes");
        const fresh = yield* overviewWith(
          fixedGitHubAccess(Option.some(accessReport([incident]))),
          cycle(failures),
        );
        assert.deepStrictEqual(tags(fresh.needsYou), ["github-access:app-owner:basaltbytes"]);
        yield* TestClock.adjust("1 second");
        const stale = yield* overviewWith(
          fixedGitHubAccess(Option.some(accessReport([incident]))),
          cycle(failures),
        );
        assert.deepStrictEqual(tags(stale.needsYou), expected);
      }),
  );

  it.effect("says that checks fail after three failed checks in a row", () =>
    Effect.gen(function* () {
      const failing = (failures: number) =>
        fixedGitHubAccess(
          Option.some(accessReport([])),
          Option.some({
            errorTag: "GitHubApiError",
            message: "GitHub returned HTTP status 502",
            since: DateTime.makeUnsafe(0),
            failures,
          }),
        );
      const twice = yield* overviewWith(failing(2), cycle([], []));
      assert.deepStrictEqual(tags(twice.needsYou), []);
      const thrice = yield* overviewWith(failing(3), cycle([], []));
      assert.deepStrictEqual(tags(thrice.needsYou), ["failing 3"]);
      const [need] = thrice.needsYou;
      assert(need?._tag === "GitHubAccessCheckFailedNeed");
      assert.strictEqual(need.since, "1970-01-01T00:00:00.000Z");
      // A dismissal holds through later failures.
      assert.deepStrictEqual(
        attentionKey(need).revision,
        attentionKey(GitHubAccessCheckFailedNeed.make({ ...need, failures: 7 })).revision,
      );
      // Only an instance admin sees it.
      const member = yield* overviewWith(failing(3), cycle([], []), alphaMember);
      assert.deepStrictEqual(tags(member.needsYou), []);
    }),
  );

  describe("with a GitHub token that can't be used", () => {
    const signedOut =
      "gh isn't signed in to github.com. Run gh auth login as the user that runs usine.";
    const tokenFailure = (on: RepositoryName, message = signedOut) =>
      pollFailed({
        repository: on,
        errorTag: "GitHubTokenUnavailableError",
        message,
      });
    /** A cycle where every repository's poll failed for the token. */
    const tokenCycle = (message: string, others: ReadonlyArray<GitHubPollFailure> = []) =>
      cycle([tokenFailure(repository, message), tokenFailure(sibling, message), ...others], []);
    /** The token's record: it can't be used since `since`, in epoch ms. */
    const tokenRecord = (message: string, since: number) =>
      Option.some(TokenUnavailability.make({ message, since: DateTime.makeUnsafe(since) }));
    // A personal identity has no access check; a clean report explains nothing either.
    const noProblem = fixedGitHubAccess(Option.some(accessReport([])));

    it.effect("shows one entry instead of each repository's poll failure", () =>
      Effect.gen(function* () {
        const expression = pollFailure(repository, "ExpressionEvaluationError");
        const overview = yield* overviewWith(
          noProblem,
          tokenCycle(signedOut, [expression]),
          undefined,
          tokenRecord(signedOut, 60_000),
        );
        assert.deepStrictEqual(tags(overview.needsYou), [
          `token 1970-01-01T00:01:00.000Z ${signedOut}`,
          `poll ${repository} ExpressionEvaluationError -`,
        ]);
        // The failures still mark their projects.
        assert.deepStrictEqual(
          overview.projects.map(({ status }) => status),
          ["needs-you", "needs-you"],
        );
        // A project member doesn't see the entry, so they see their repository's failures.
        const member = yield* overviewWith(
          noProblem,
          tokenCycle(signedOut, [expression]),
          alphaMember,
          tokenRecord(signedOut, 60_000),
        );
        assert.deepStrictEqual(tags(member.needsYou), [
          `poll ${repository} GitHubTokenUnavailableError -`,
          `poll ${repository} ExpressionEvaluationError -`,
        ]);
      }),
    );

    it.effect("keeps a dismissal while polls keep failing for the token", () =>
      Effect.gen(function* () {
        const expired =
          "The gh token for github.com has expired, and gh couldn't refresh it. Run gh auth login.";
        const poll = yield* Ref.make(Option.some(tokenCycle(signedOut)));
        const token = yield* Ref.make(tokenRecord(signedOut, 60_000));
        const approved = yield* Ref.make<ReadonlyArray<RecordedApproval>>([]);
        const moved = yield* Ref.make<ItemLabelMutation | null>(null);
        const reads = yield* Ref.make(0);
        const revision = yield* Ref.make(Option.some(ProjectionRevision.make(1)));
        const loaded = yield* twoProjects;
        yield* Effect.gen(function* () {
          const operator = yield* Operator;
          const shown = yield* operator.overview;
          const need = shown.needsYou.find(({ _tag }) => _tag === "GitHubTokenNeed");
          assert(need !== undefined);
          yield* operator.dismissNeed(attentionKey(known(need)));

          // The reason changes while the polls keep failing: the entry stays dismissed, with the
          // newest reason, and the dismissed entry still leaves out the poll failures.
          yield* Ref.set(poll, Option.some(tokenCycle(expired)));
          yield* Ref.set(token, tokenRecord(expired, 60_000));
          const later = yield* operator.overview;
          assert.deepStrictEqual(tags(later.needsYou), []);
          assert.deepStrictEqual(tags(later.dismissedNeeds), [
            `token 1970-01-01T00:01:00.000Z ${expired}`,
          ]);

          // The polls succeed, then fail again: a new entry.
          yield* Ref.set(poll, Option.some(cycle([], [])));
          yield* Ref.set(token, Option.none());
          yield* operator.overview;
          yield* Ref.set(poll, Option.some(tokenCycle(signedOut)));
          yield* Ref.set(token, tokenRecord(signedOut, 180_000));
          const again = yield* operator.overview;
          assert.deepStrictEqual(tags(again.needsYou), [
            `token 1970-01-01T00:03:00.000Z ${signedOut}`,
          ]);
        }).pipe(
          Effect.provide(
            testLayer(
              approved,
              moved,
              reads,
              revision,
              snapshot,
              noCycleBudgets,
              undefined,
              [],
              [],
              [],
              Effect.succeed([]),
              { poll: Ref.get(poll), token: Ref.get(token) },
            ).pipe(Layer.provide(fixedInstanceLayer(loaded)), Layer.provide(noProblem)),
          ),
        );
      }),
    );
  });

  it.effect("defers pruning dismissals until the access check reports", () =>
    Effect.gen(function* () {
      const failure = pollFailure(repository, "ExpressionEvaluationError");
      const poll = yield* Ref.make(Option.some(cycle([failure], [])));
      const latest = yield* Ref.make(Option.none<AccessReport>());
      const access = Layer.succeed(GitHubAccess)({
        latest: Ref.get(latest),
        failure: Effect.succeedNone,
        check: Effect.die("this test never checks"),
        hint: Effect.void,
        explain: () => Effect.die("this test never explains"),
      });
      const approved = yield* Ref.make<ReadonlyArray<RecordedApproval>>([]);
      const moved = yield* Ref.make<ItemLabelMutation | null>(null);
      const reads = yield* Ref.make(0);
      const revision = yield* Ref.make(Option.some(ProjectionRevision.make(1)));
      const loaded = yield* twoProjects;
      yield* Effect.gen(function* () {
        const operator = yield* Operator;
        const shown = yield* operator.overview;
        const need = shown.needsYou.find(({ _tag }) => _tag === "SourceFailureNeed");
        assert(need !== undefined);
        yield* operator.dismissNeed(attentionKey(known(need)));
        const dismissedTags = (view: FactoryOverview) => tags(view.dismissedNeeds);

        // The failure clears while no check has reported: its dismissal stays.
        yield* Ref.set(poll, Option.some(cycle([], [])));
        yield* operator.overview;
        yield* Ref.set(poll, Option.some(cycle([failure], [])));
        const kept = yield* operator.overview;
        assert.deepStrictEqual(dismissedTags(kept), [
          `poll ${repository} ExpressionEvaluationError -`,
        ]);

        // After a report, a cleared failure loses its dismissal.
        yield* Ref.set(latest, Option.some(accessReport([])));
        yield* Ref.set(poll, Option.some(cycle([], [])));
        yield* operator.overview;
        yield* Ref.set(poll, Option.some(cycle([failure], [])));
        const after = yield* operator.overview;
        assert.deepStrictEqual(dismissedTags(after), []);
        assert.deepStrictEqual(tags(after.needsYou), [
          `poll ${repository} ExpressionEvaluationError -`,
        ]);
      }).pipe(
        Effect.provide(
          testLayer(
            approved,
            moved,
            reads,
            revision,
            snapshot,
            noCycleBudgets,
            undefined,
            [],
            [],
            [],
            Effect.succeed([]),
            { poll: Ref.get(poll) },
          ).pipe(Layer.provide(fixedInstanceLayer(loaded)), Layer.provide(access)),
        ),
      );
    }),
  );

  it.effect("keeps a dismissal while later checks find the same problem", () =>
    Effect.gen(function* () {
      const latest = yield* Ref.make(Option.some(accessReport([incident, suspended])));
      const access = Layer.succeed(GitHubAccess)({
        latest: Ref.get(latest),
        failure: Effect.succeedNone,
        check: Effect.die("this test never checks"),
        hint: Effect.void,
        explain: () => Effect.die("this test never explains"),
      });
      const approved = yield* Ref.make<ReadonlyArray<RecordedApproval>>([]);
      const moved = yield* Ref.make<ItemLabelMutation | null>(null);
      const reads = yield* Ref.make(0);
      const revision = yield* Ref.make(Option.some(ProjectionRevision.make(1)));
      const problems = (needs: ReadonlyArray<NeedView>) =>
        needs.flatMap((entry) => (entry._tag === "GitHubAccessNeed" ? [entry.problem] : []));
      yield* Effect.gen(function* () {
        const operator = yield* Operator;
        const before = yield* operator.overview;
        for (const need of before.needsYou.filter(({ _tag }) => _tag === "GitHubAccessNeed"))
          yield* operator.dismissNeed(attentionKey(known(need)));

        // A later check finds the same problems; GitHub now names neither who suspended the
        // installation nor the same time.
        const resuspended = AppInstallationSuspended.make({
          ...suspended,
          suspendedBy: Option.none(),
          suspendedAt: DateTime.makeUnsafe("2026-12-07T09:30:00Z"),
        });
        yield* Ref.set(
          latest,
          Option.some(
            AccessReport.make({
              checkedAt: DateTime.makeUnsafe(1_000),
              problems: [incident, resuspended],
              covered: [],
            }),
          ),
        );
        const later = yield* operator.overview;
        assert.deepStrictEqual(problems(later.needsYou), []);
        assert.deepStrictEqual(
          problems(later.dismissedNeeds),
          [incident, resuspended].map(accessProblemView),
        );

        // The problem changes: it now names a second repository.
        const changed = AppOwnedByOtherAccount.make({
          ...incident,
          repositories: [repository, sibling],
        });
        yield* Ref.set(latest, Option.some(accessReport([changed, resuspended])));
        const after = yield* operator.overview;
        assert.deepStrictEqual(problems(after.needsYou), [accessProblemView(changed)]);
        assert.deepStrictEqual(problems(after.dismissedNeeds), [accessProblemView(resuspended)]);
      }).pipe(
        Effect.provide(
          testLayer(approved, moved, reads, revision).pipe(
            Layer.provide(fixtureCurrentInstance),
            Layer.provide(access),
          ),
        ),
      );
    }),
  );

  it.effect(
    "reads the latest check without checking, and no check before the first one or without a GitHub App",
    () =>
      Effect.gen(function* () {
        const approved = yield* Ref.make<ReadonlyArray<RecordedApproval>>([]);
        const moved = yield* Ref.make<ItemLabelMutation | null>(null);
        const reads = yield* Ref.make(0);
        const revision = yield* Ref.make(Option.some(ProjectionRevision.make(1)));
        const read = (access: Layer.Layer<never>) =>
          Effect.flatMap(Operator, (operator) => operator.githubAccess).pipe(
            Effect.provide(
              testLayer(approved, moved, reads, revision).pipe(
                Layer.provide(fixtureCurrentInstance),
                Layer.provide(access),
              ),
            ),
          );
        const unchecked = GitHubAccessView.make({ checkedAt: null, problems: [] });
        const checked = yield* read(Option.some(accessReport([incident])).pipe(fixedGitHubAccess));
        assert.deepStrictEqual(
          checked,
          GitHubAccessView.make({
            checkedAt: "1970-01-01T00:00:00.000Z",
            problems: [accessProblemEntry(incident)],
          }),
        );
        // A check of this monitor dies, so the read doesn't check.
        const before = yield* read(Option.none<AccessReport>().pipe(fixedGitHubAccess));
        assert.deepStrictEqual(before, unchecked);
        const withoutApp = yield* read(Layer.empty);
        assert.deepStrictEqual(withoutApp, unchecked);
      }),
  );

  it.effect("checks now and returns the problems, or refuses without a GitHub App", () =>
    Effect.gen(function* () {
      const approved = yield* Ref.make<ReadonlyArray<RecordedApproval>>([]);
      const moved = yield* Ref.make<ItemLabelMutation | null>(null);
      const reads = yield* Ref.make(0);
      const revision = yield* Ref.make(Option.some(ProjectionRevision.make(1)));
      const checked = yield* Effect.flatMap(
        Operator,
        (operator) => operator.checkGitHubAccess,
      ).pipe(
        Effect.provide(
          testLayer(approved, moved, reads, revision).pipe(
            Layer.provide(fixtureCurrentInstance),
            Layer.provide(fixedGitHubAccess(Option.some(accessReport([incident])))),
          ),
        ),
      );
      assert.deepStrictEqual(
        checked,
        GitHubAccessView.make({
          checkedAt: "1970-01-01T00:00:00.000Z",
          problems: [accessProblemEntry(incident)],
        }),
      );
      const refused = yield* Effect.flatMap(
        Operator,
        (operator) => operator.checkGitHubAccess,
      ).pipe(
        Effect.flip,
        Effect.provide(
          testLayer(approved, moved, reads, revision).pipe(Layer.provide(fixtureCurrentInstance)),
        ),
      );
      assert.strictEqual(refused._tag, "BackendUnavailableError");
    }),
  );
});

describe("Source failures in Needs attention", () => {
  const plugin = testPlugin("test", {
    messages: [
      unreachableMessage("test.unreachable"),
      {
        code: MessageCode.make("test.read_failed"),
        data: Schema.Struct({ item: Schema.String }),
        title: Option.some(MessageTemplate.make("Reading {item} failed")),
        template: MessageTemplate.make("usine couldn't read {item}."),
      },
    ],
  });
  const report = (
    key: string,
    fields: Pick<SourceFailureReport, "code" | "data" | "severity" | "cause">,
  ) =>
    SourceFailureReport.make({
      key,
      ...fields,
      repository: Option.some(repository),
      loop: Option.none(),
      repairs: [],
    });
  const unreachable = report("reach:pager.example", {
    code: "test.unreachable",
    data: { host: "pager.example", attempts: 3 },
    severity: "warning",
    cause: Option.none(),
  });
  const reads = [1, 2, 3, 4, 5].map((item) =>
    report(`read:${item}`, {
      code: "test.read_failed",
      data: { item: `ping-${item}` },
      severity: "information",
      cause: Option.some({ _tag: "Failure", key: unreachable.key }),
    }),
  );
  const failureKeys = (needs: ReadonlyArray<NeedView>) =>
    needs.flatMap((need) => (need._tag === "SourceFailureNeed" ? [need.failure.key] : []));
  const alphaMember = projectBinding("alpha");

  it.effect(
    "shows the failure that explains the others alone, shown or dismissed, and each failure once nothing explains it",
    () =>
      Effect.gen(function* () {
        const store = yield* Effect.provide(SourceFailures, SourceFailures.layer);
        const failures = pluginFailures(plugin, store);
        const fixtureInstance = yield* instance;
        const config = yield* Schema.decodeEffect(UsineConfig)({
          version: 2,
          repos: [{ name: repository }],
          projects: [{ id: "alpha", name: "Alpha", repositories: [repository] }],
        });
        const loaded = LoadedInstance.make({ ...fixtureInstance, config, loops: [] });
        const approved = yield* Ref.make<ReadonlyArray<RecordedApproval>>([]);
        const moved = yield* Ref.make<ItemLabelMutation | null>(null);
        const overviewReads = yield* Ref.make(0);
        const revision = yield* Ref.make(Option.some(ProjectionRevision.make(1)));
        yield* Effect.gen(function* () {
          const operator = yield* Operator;
          const asMember = operator.overview.pipe(
            Effect.provideService(RequestPermissions, alphaMember),
          );

          yield* failures.replace([unreachable, ...reads]);
          const explained = yield* asMember;
          assert.deepStrictEqual(failureKeys(explained.needsYou), [unreachable.key]);
          const entry = explained.needsYou.find((need) => need._tag === "SourceFailureNeed");
          assert(entry?._tag === "SourceFailureNeed");
          assert.strictEqual(entry.id, `source-failure:test:${unreachable.key}`);
          assert.strictEqual(entry.source, plugin.name);
          assert.strictEqual(entry.failure.title, "pager.example is unreachable");
          assert.strictEqual(
            entry.failure.message,
            "usine couldn't reach pager.example after 3 attempts.",
          );
          assert.strictEqual(entry.failure.severity, "warning");
          // The explained failures still mark their project.
          assert.strictEqual(explained.projects[0]?.status, "needs-you");

          // Dismissed, the explaining entry still leaves out the failures it explains.
          yield* operator.dismissNeed(attentionKey(entry));
          const dismissed = yield* asMember;
          assert.deepStrictEqual(failureKeys(dismissed.needsYou), []);
          assert.deepStrictEqual(failureKeys(dismissed.dismissedNeeds), [unreachable.key]);

          // Once the plugin's list no longer holds it, the cause explains nothing.
          yield* failures.replace(reads);
          const unexplained = yield* asMember;
          assert.deepStrictEqual(
            failureKeys(unexplained.needsYou),
            reads.map(({ key }) => key),
          );
          assert.deepStrictEqual(
            unexplained.needsYou.flatMap((need) =>
              need._tag === "SourceFailureNeed"
                ? [[need.failure.title, need.failure.severity]]
                : [],
            ),
            reads.map((_, index) => [`Reading ping-${index + 1} failed`, "information"]),
          );
        }).pipe(
          Effect.provide(
            testLayer(
              approved,
              moved,
              overviewReads,
              revision,
              snapshot,
              noCycleBudgets,
              undefined,
              [],
              [],
              [],
              Effect.succeed([]),
              { poll: Effect.succeedNone, schedule: Effect.succeedNone, failures: store.current },
            ).pipe(Layer.provide(fixedInstanceLayer(loaded))),
          ),
        );
      }),
  );
});

/** The outcome of an Operator member's access check for a caller with `grants`. */
const accessCheck = (
  call: Effect.Effect<unknown, { readonly _tag: string }>,
  grants: ReadonlyArray<PermissionGrant>,
) =>
  call.pipe(
    Effect.provideService(RequestPermissions, grants),
    Effect.exit,
    Effect.map((exit) =>
      Option.exists(Exit.findErrorOption(exit), ({ _tag }) => _tag === "AccessDenied")
        ? "AccessDenied"
        : "Passed",
    ),
  );

describe("Operator write access", () => {
  const alpha = ProjectScope.make({ project: ProjectId.make("alpha") });
  const beta = ProjectScope.make({ project: ProjectId.make("beta") });
  const instanceScope = InstanceScope.make();
  const askId = CycleBudgetAskId.make("alpha-budget");
  const ask = CycleBudgetAsk.make({
    id: askId,
    itemKey,
    repository,
    loop: LoopName.make("alpha/review"),
    limit: CycleLimit.make(3),
    counts: [
      LoopCycleCount.make({
        loop: LoopName.make("alpha/review"),
        admitted: CycleCount.make(3),
        completed: CycleCount.make(3),
      }),
    ],
  });
  const betaAskId = CycleBudgetAskId.make("beta-budget");
  const betaAsk = CycleBudgetAsk.make({
    ...ask,
    id: betaAskId,
    itemKey: ItemKey.make("github:acme/hidden:7"),
    repository: RepositoryName.make("acme/hidden"),
    loop: LoopName.make("beta/review"),
    counts: [
      LoopCycleCount.make({
        loop: LoopName.make("beta/review"),
        admitted: CycleCount.make(3),
        completed: CycleCount.make(3),
      }),
    ],
  });
  const answeredAskId = CycleBudgetAskId.make("answered-budget");
  const budgets = Layer.effect(
    CycleBudgets,
    Effect.map(CycleBudgets, (service) => ({
      ...service,
      asks: Effect.succeed([ask, betaAsk]),
      resetRepository: (id: CycleBudgetAskId) =>
        Effect.succeed(id === answeredAskId ? Option.some(repository) : Option.none()),
      reset: () => Effect.succeed([]),
    })),
  ).pipe(Layer.provide(noCycleBudgets));
  const move = BoardMove.make({
    repository,
    item: GitHubItemNumber.make(31),
    toLane: BoardLaneId.make("authored:In review"),
  });
  const need = AttentionKey.make({ id: "need-1", revision: AttentionRevision.make("1") });
  const edit = EditAndRetry.make({ task: snapshot.task, agent: agentFile.name });
  const intervention = Schema.decodeEffect(SessionIntervention)({
    attemptId,
    action: { _tag: "Steer", message: "Continue" },
  });
  const local = WorkerName.make("local");

  /**
   * A write operation's sample input with a target in project alpha, or on the instance, the tool
   * arguments that decode to it, the target, scope, and permission that a request of it states,
   * and the Operator member that its handler calls, if the Operator answers it.
   */
  interface Sample<Input> {
    readonly raw: RawWriteRequest;
    readonly input: Input;
    readonly target: string;
    readonly scope: AccessScope;
    readonly permission: WritePermission;
    readonly call: Option.Option<
      (
        operator: Operator["Service"],
        input: Input,
      ) => Effect.Effect<unknown, { readonly _tag: string }>
    >;
  }
  const inRun = (
    call: (
      operator: Operator["Service"],
      runId: RunId,
    ) => Effect.Effect<unknown, { readonly _tag: string }>,
    body?: Schema.Json,
  ): Sample<RunId> => ({
    raw: { params: { runId }, body },
    input: runId,
    target: `run ${runId}`,
    scope: alpha,
    permission: "operate",
    call: Option.some(call),
  });
  const onInstance = (body?: Schema.Json): Sample<void> => ({
    raw: { params: {}, body },
    input: undefined,
    target: "the instance",
    scope: instanceScope,
    permission: "admin",
    call: Option.none(),
  });
  const editBody = { task: snapshot.task, agent: agentFile.name };
  const mergeHead = CommitSha.make("c".repeat(40));
  const outcome = OutcomeName.make("passed");
  const needBody = { id: "need-1", revision: "1" };
  type Samples = { readonly [K in WriteOperation]: Sample<WriteInputs[K]> };
  const samples: Samples = {
    approve: inRun((operator, id) => operator.approve(id)),
    retry: inRun((operator, id) => operator.retry(id)),
    cancel: inRun((operator, id) => operator.cancel(id)),
    resolveFailure: inRun((operator, id) => operator.resolveFailure(id, attemptId), { attemptId }),
    retryEffect: {
      ...inRun((operator, id) => operator.retryEffect(id, 17)),
      raw: { params: { runId, applicationId: "17" }, body: undefined },
    },
    applyCiLabels: inRun((operator, id) => operator.applyCiLabels(id, attemptId), { attemptId }),
    pickOutcome: inRun((operator, id) => operator.pickOutcome(id, attemptId, outcome), {
      attemptId,
      outcome,
    }),
    editAndRetry: inRun((operator, id) => operator.editAndRetry(id, edit), editBody),
    retryWithCurrentAgent: inRun((operator, id) => operator.retryWithCurrentAgent(id)),
    runAgain: inRun((operator, id) => operator.runAgain(id, edit), editBody),
    intervene: inRun(
      (operator, id) => Effect.flatMap(intervention, (input) => operator.intervene(id, input)),
      { attemptId, action: { _tag: "Steer", message: "Continue" } },
    ),
    moveProjectItem: {
      raw: {
        params: { project: "alpha", item: "31" },
        body: { repository, toLane: "authored:In review" },
      },
      input: move,
      target: `${repository}#31`,
      scope: alpha,
      permission: "operate",
      call: Option.some((operator, input) => operator.moveBoardItem(input)),
    },
    moveBoardItem: {
      raw: {
        params: { owner: "basaltbytes", repository: "usine", item: "31" },
        body: { toLane: "authored:In review" },
      },
      input: move,
      target: `${repository}#31`,
      scope: alpha,
      permission: "operate",
      call: Option.some((operator, input) => operator.moveBoardItem(input)),
    },
    mergePullRequest: {
      raw: {
        params: { owner: "basaltbytes", repository: "usine", item: "31" },
        body: { head: mergeHead },
      },
      input: PullRequestMerge.make({
        repository,
        pullRequest: GitHubItemNumber.make(31),
        head: mergeHead,
      }),
      target: `${repository}#31 at ${mergeHead.slice(0, 7)}`,
      scope: alpha,
      permission: "maintain",
      call: Option.some((operator, input) => operator.mergePullRequest(input)),
    },
    pause: {
      raw: { params: { loop: "deploy" }, body: undefined },
      input: LoopName.make("deploy"),
      target: "loop alpha/deploy",
      scope: alpha,
      permission: "operate",
      call: Option.some((operator, input) => operator.pause(input)),
    },
    unpause: {
      raw: { params: { loop: "deploy" }, body: undefined },
      input: LoopName.make("deploy"),
      target: "loop alpha/deploy",
      scope: alpha,
      permission: "operate",
      call: Option.some((operator, input) => operator.unpause(input)),
    },
    pauseProjectLoop: {
      raw: { params: { project: "alpha", loop: "review" }, body: undefined },
      input: LoopName.make("alpha/review"),
      target: "loop alpha/review",
      scope: alpha,
      permission: "operate",
      call: Option.some((operator, input) => operator.pause(input)),
    },
    unpauseProjectLoop: {
      raw: { params: { project: "alpha", loop: "review" }, body: undefined },
      input: LoopName.make("alpha/review"),
      target: "loop alpha/review",
      scope: alpha,
      permission: "operate",
      call: Option.some((operator, input) => operator.unpause(input)),
    },
    resetCycleBudget: {
      raw: { params: {}, body: { askId } },
      input: askId,
      target: `cycle budget ask ${askId}`,
      scope: alpha,
      permission: "operate",
      call: Option.some((operator, input) => operator.resetCycleBudget(input)),
    },
    dismissNeed: {
      raw: { params: {}, body: needBody },
      input: need,
      target: "attention item need-1",
      scope: instanceScope,
      permission: "admin",
      call: Option.some((operator, input) => operator.dismissNeed(input)),
    },
    undoDismissNeed: {
      raw: { params: {}, body: needBody },
      input: need,
      target: "attention item need-1",
      scope: instanceScope,
      permission: "admin",
      call: Option.some((operator, input) => operator.undoDismissNeed(input)),
    },
    runWorkerPreflight: {
      raw: { params: { worker: "local" }, body: undefined },
      input: local,
      target: "worker local",
      scope: instanceScope,
      permission: "admin",
      call: Option.some((operator, input) => operator.runWorkerPreflight(input)),
    },
    discardLeftovers: {
      raw: { params: { worker: "local" }, body: undefined },
      input: local,
      target: "worker local",
      scope: instanceScope,
      permission: "admin",
      call: Option.some((operator, input) => operator.discardLeftovers(input)),
    },
    runPluginPreflight: {
      raw: { params: { name: "echo" }, body: undefined },
      input: PluginName.make("echo"),
      target: "plugin echo",
      scope: instanceScope,
      permission: "admin",
      call: Option.some((operator, input) => operator.runPluginPreflight(input)),
    },
    upgradeStatus: onInstance(),
    cancelUpgrade: onInstance(),
    requestUpgrade: onInstance({ timing: "idle" }),
    workers: onInstance(),
    configurationRepositories: onInstance(),
    checkGitHubAccess: {
      ...onInstance(),
      call: Option.some((operator) => operator.checkGitHubAccess),
    },
    githubAccess: {
      ...onInstance(),
      call: Option.some((operator) => operator.githubAccess),
    },
  };

  /**
   * Checks that the sample's tool arguments decode to its input; that a request of `operation`
   * states the sample's target, scope, and permission, also for a caller who can only read that
   * scope; that this access passes the operation's check and the same access elsewhere doesn't;
   * and that a caller who can't read the scope can't resolve the target.
   */
  const verify = <K extends WriteOperation>(operator: Operator["Service"], operation: K) =>
    Effect.gen(function* () {
      const sample = samples[operation];
      const request = yield* decodeWriteRequest(operation, sample.raw);
      assert.deepStrictEqual(request.input, sample.input, `${operation} decodes its arguments`);
      const stated = (resolution: CallResolution<unknown>) => [
        resolution.target,
        resolution.scope,
        resolution.permission,
      ];
      const resolution = yield* operator.resolveWrite(request);
      assert.deepStrictEqual(
        stated(resolution),
        [sample.target, sample.scope, sample.permission],
        operation,
      );
      const reader = yield* operator
        .resolveWrite(request)
        .pipe(
          Effect.provideService(RequestPermissions, [
            PermissionGrant.make({ permission: "read", scope: sample.scope }),
          ]),
        );
      assert.deepStrictEqual(
        stated(reader),
        [sample.target, sample.scope, sample.permission],
        `${operation} for a caller who can read only its scope`,
      );
      const name = OperationName.make(operation);
      const elsewhere =
        resolution.scope._tag === "Project"
          ? callCeiling({ operation: name, permission: resolution.permission, scope: beta })
          : callCeiling({ operation: name, permission: "operate", scope: alpha });
      if (Option.isSome(sample.call)) {
        const call = sample.call.value(operator, sample.input);
        const allowed = yield* accessCheck(
          call,
          callCeiling({
            operation: name,
            permission: resolution.permission,
            scope: resolution.scope,
          }),
        );
        assert.strictEqual(
          allowed,
          "Passed",
          `${operation} with the access that its request states`,
        );
        const refused = yield* accessCheck(call, elsewhere);
        assert.strictEqual(refused, "AccessDenied", `${operation} with that access elsewhere`);
      }
      if (resolution.scope._tag === "Project") {
        const unreadable = yield* operator
          .resolveWrite(request)
          .pipe(
            Effect.provideService(RequestPermissions, [
              PermissionGrant.make({ permission: "read", scope: beta }),
            ]),
            Effect.flip,
          );
        assert.strictEqual(unreadable._tag, "CallTargetNotFoundError", operation);
      }
    });

  it.effect(
    "states each write's target, and allows a call with that access but not elsewhere",
    () =>
      Effect.gen(function* () {
        const approved = yield* Ref.make<ReadonlyArray<RecordedApproval>>([]);
        const moved = yield* Ref.make<ItemLabelMutation | null>(null);
        const reads = yield* Ref.make(0);
        const revision = yield* Ref.make(Option.some(ProjectionRevision.make(1)));
        const loaded = yield* projectLoopsInstance;
        const operations = Object.keys(writeDeclarations).filter(isWriteOperation);
        assert.lengthOf(operations, 31);
        const unknownField = yield* decodeWriteRequest("resolveFailure", {
          params: { runId },
          body: { attemptId, note: "extra" },
        }).pipe(Effect.flip);
        assert.strictEqual(unknownField._tag, "SchemaError", "a body with an unknown field");
        yield* Effect.gen(function* () {
          const operator = yield* Operator;
          for (const operation of operations) yield* verify(operator, operation);
        }).pipe(
          Effect.provide(
            testLayer(approved, moved, reads, revision, snapshot, budgets).pipe(
              Layer.provide(fixedInstanceLayer(loaded)),
            ),
          ),
        );
      }),
  );

  it.effect(
    "resolves a run's target in its repository's current project, and checks it before the run's state",
    () =>
      Effect.gen(function* () {
        const projectLoops = [LoopFile.make({ ...loop, name: LoopName.make("alpha/review") })];
        const approved = yield* Ref.make<ReadonlyArray<RecordedApproval>>([]);
        const moved = yield* Ref.make<ItemLabelMutation | null>(null);
        const reads = yield* Ref.make(0);
        const revision = yield* Ref.make(Option.some(ProjectionRevision.make(1)));
        const currentInstance = yield* Effect.flatMap(
          repositoryOwnedBy("alpha", projectLoops),
          Ref.make,
        );
        // A closed run, which a run operation refuses for its state after the access check.
        const closed = RunSnapshot.make({
          ...snapshot,
          run: Run.make({ ...snapshot.run, state: RunState.Succeeded.make() }),
        });
        const runOperations = [
          "approve",
          "retry",
          "cancel",
          "resolveFailure",
          "applyCiLabels",
          "retryEffect",
          "editAndRetry",
          "retryWithCurrentAgent",
          "runAgain",
          "intervene",
        ] as const;
        yield* Effect.gen(function* () {
          const operator = yield* Operator;
          const scopes = { alpha, beta, removed: instanceScope };
          for (const owner of ["alpha", "beta", "removed"] as const) {
            yield* Effect.flatMap(repositoryOwnedBy(owner, projectLoops), (current) =>
              Ref.set(currentInstance, current),
            );
            for (const operation of runOperations) {
              const { call } = samples[operation];
              if (Option.isNone(call)) return assert.fail(`${operation} has no member`);
              const resolution = yield* operator.resolveWrite({ operation, input: runId });
              assert.deepStrictEqual(resolution.scope, scopes[owner], `${operation}, ${owner}`);
              const outcomes = yield* Effect.forEach(["alpha", "beta"] as const, (project) =>
                accessCheck(call.value(operator, runId), projectBinding(project)),
              );
              assert.deepStrictEqual(
                outcomes,
                [
                  owner === "alpha" ? "Passed" : "AccessDenied",
                  owner === "beta" ? "Passed" : "AccessDenied",
                ],
                `${operation}, ${owner}`,
              );
              const viewer = yield* accessCheck(
                call.value(operator, runId),
                projectBinding(owner === "beta" ? "beta" : "alpha", "viewer"),
              );
              assert.strictEqual(viewer, "AccessDenied", `${operation}, ${owner}`);
            }
          }
        }).pipe(
          Effect.provide(
            testLayer(approved, moved, reads, revision, closed).pipe(
              Layer.provide(settableInstanceLayer(currentInstance)),
            ),
          ),
        );
      }),
  );

  it.effect("checks the reset of each open ask on its own repository's project", () =>
    Effect.gen(function* () {
      const approved = yield* Ref.make<ReadonlyArray<RecordedApproval>>([]);
      const moved = yield* Ref.make<ItemLabelMutation | null>(null);
      const reads = yield* Ref.make(0);
      const revision = yield* Ref.make(Option.some(ProjectionRevision.make(1)));
      const loaded = yield* projectLoopsInstance;
      yield* Effect.gen(function* () {
        const operator = yield* Operator;
        for (const [id, owner, other] of [
          [askId, "alpha", "beta"],
          [betaAskId, "beta", "alpha"],
        ] as const) {
          const allowed = yield* accessCheck(operator.resetCycleBudget(id), projectBinding(owner));
          assert.strictEqual(allowed, "Passed", `${id} for ${owner}`);
          const refused = yield* accessCheck(operator.resetCycleBudget(id), projectBinding(other));
          assert.strictEqual(refused, "AccessDenied", `${id} for ${other}`);
        }
      }).pipe(
        Effect.provide(
          testLayer(approved, moved, reads, revision, snapshot, budgets).pipe(
            Layer.provide(fixedInstanceLayer(loaded)),
          ),
        ),
      );
    }),
  );

  it.effect("checks a repeated reset of an answered ask on the ask's project", () =>
    Effect.gen(function* () {
      const approved = yield* Ref.make<ReadonlyArray<RecordedApproval>>([]);
      const moved = yield* Ref.make<ItemLabelMutation | null>(null);
      const reads = yield* Ref.make(0);
      const revision = yield* Ref.make(Option.some(ProjectionRevision.make(1)));
      const loaded = yield* projectLoopsInstance;
      yield* Effect.gen(function* () {
        const operator = yield* Operator;
        const reset = yield* operator
          .resetCycleBudget(answeredAskId)
          .pipe(Effect.provideService(RequestPermissions, projectBinding("alpha")));
        assert.deepStrictEqual(reset.replayedCiFixEventIds, []);
        const elsewhere = yield* accessCheck(
          operator.resetCycleBudget(answeredAskId),
          projectBinding("beta"),
        );
        assert.strictEqual(elsewhere, "AccessDenied");
        const unknown = yield* accessCheck(
          operator.resetCycleBudget(CycleBudgetAskId.make("unknown-budget")),
          projectBinding("alpha"),
        );
        assert.strictEqual(unknown, "AccessDenied");
      }).pipe(
        Effect.provide(
          testLayer(approved, moved, reads, revision, snapshot, budgets).pipe(
            Layer.provide(fixedInstanceLayer(loaded)),
          ),
        ),
      );
    }),
  );

  it.effect("finds no target for a request of an answered ask or an ambiguous loop", () =>
    Effect.gen(function* () {
      const approved = yield* Ref.make<ReadonlyArray<RecordedApproval>>([]);
      const moved = yield* Ref.make<ItemLabelMutation | null>(null);
      const reads = yield* Ref.make(0);
      const revision = yield* Ref.make(Option.some(ProjectionRevision.make(1)));
      const loaded = yield* projectLoopsInstance;
      yield* Effect.gen(function* () {
        const operator = yield* Operator;
        const refused = yield* operator
          .resolveWrite({ operation: "resetCycleBudget", input: answeredAskId })
          .pipe(Effect.flip);
        assert.strictEqual(refused.message, "The cycle budget ask of the call was not found.");
        const missing = yield* operator
          .resolveWrite({ operation: "pause", input: LoopName.make("review") })
          .pipe(Effect.flip);
        assert.strictEqual(missing.message, "The loop of the call was not found.");
      }).pipe(
        Effect.provide(
          testLayer(approved, moved, reads, revision, snapshot, budgets).pipe(
            Layer.provide(fixedInstanceLayer(loaded)),
          ),
        ),
      );
    }),
  );
});

describe("Operator.setup", () => {
  const unavailable = BackendUnavailableError.make({
    message: "GitHub isn't connected. Finish setup to use operator actions.",
  });
  const setupLayer = (
    dismissed: Ref.Ref<ReadonlyArray<AttentionAcknowledgement>>,
    undone: Ref.Ref<ReadonlyArray<AttentionKey>>,
  ) =>
    Operator.setup("SecretsFileError").pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(OperatorObservation)({
            overview: Effect.succeed(
              ReadyOverview.make({ projects: [], loops: [], needsYou: [], webPages: "essential" }),
            ),
          }),
          Layer.mock(AttentionAcknowledgements)({
            dismiss: (acknowledgement) =>
              Ref.update(dismissed, (entries) => [...entries, acknowledgement]),
            undo: (key) => Ref.update(undone, (entries) => [...entries, key]),
          }),
          fixtureCurrentInstance,
        ),
      ),
    );

  it.effect("answers reads and admin dismissals", () =>
    Effect.gen(function* () {
      const dismissed = yield* Ref.make<ReadonlyArray<AttentionAcknowledgement>>([]);
      const undone = yield* Ref.make<ReadonlyArray<AttentionKey>>([]);
      const key = AttentionKey.make({ id: "need-1", revision: AttentionRevision.make("1") });
      yield* Effect.gen(function* () {
        const operator = yield* Operator;
        const overview = yield* operator.overview;
        assert(overview._tag === "NeedsSetup");
        assert.strictEqual(overview.errorTag, "SecretsFileError");
        assert.strictEqual(overview.webPages, "essential");

        const denied = yield* operator
          .dismissNeed(key)
          .pipe(Effect.provideService(RequestPermissions, []), Effect.flip);
        assert.strictEqual(denied._tag, "AccessDenied");
        const afterDenial = yield* Ref.get(dismissed);
        assert.deepStrictEqual(afterDenial, []);

        yield* operator.dismissNeed(key);
        const afterDismissal = yield* Ref.get(dismissed);
        assert.deepStrictEqual(
          afterDismissal.map(({ id }) => id),
          [key.id],
        );

        const undoDenied = yield* operator
          .undoDismissNeed(key)
          .pipe(Effect.provideService(RequestPermissions, []), Effect.flip);
        assert.strictEqual(undoDenied._tag, "AccessDenied");
        const afterUndoDenial = yield* Ref.get(undone);
        assert.deepStrictEqual(afterUndoDenial, []);

        yield* operator.undoDismissNeed(key);
        const afterUndo = yield* Ref.get(undone);
        assert.deepStrictEqual(afterUndo, [key]);
      }).pipe(Effect.provide(setupLayer(dismissed, undone)));
    }),
  );

  it.effect("finds only the targets on the instance for a supervisor's request", () =>
    Effect.gen(function* () {
      const dismissed = yield* Ref.make<ReadonlyArray<AttentionAcknowledgement>>([]);
      const undone = yield* Ref.make<ReadonlyArray<AttentionKey>>([]);
      yield* Effect.gen(function* () {
        const operator = yield* Operator;
        const run = yield* operator
          .resolveWrite({ operation: "approve", input: runId })
          .pipe(Effect.flip);
        assert.strictEqual(run.message, "The run of the call was not found.");
        const worker = yield* operator.resolveWrite({
          operation: "runWorkerPreflight",
          input: WorkerName.make("local"),
        });
        assert.deepStrictEqual(
          [worker.target, worker.scope, worker.permission],
          ["worker local", InstanceScope.make(), "admin"],
        );
      }).pipe(Effect.provide(setupLayer(dismissed, undone)));
    }),
  );

  it.effect("refuses what needs the GitHub App in the member's span, and logs the refusal", () =>
    Effect.gen(function* () {
      const dismissed = yield* Ref.make<ReadonlyArray<AttentionAcknowledgement>>([]);
      const undone = yield* Ref.make<ReadonlyArray<AttentionKey>>([]);
      const worker = WorkerName.make("local");
      const loop = LoopName.make("alpha/deploy");
      const askId = CycleBudgetAskId.make("setup-ask");
      const edit = EditAndRetry.make({
        task: AttemptTask.make("Task"),
        agent: AgentName.make("a"),
      });
      const intervention = yield* Schema.decodeEffect(SessionIntervention)({
        attemptId,
        action: { _tag: "Steer", message: "Continue" },
      });
      const move = BoardMove.make({
        repository,
        item: CoreItemNumber.make(31),
        toLane: BoardLaneId.make("authored:ready"),
      });
      const spans: Array<Tracer.Span> = [];
      const logs: Array<unknown> = [];
      const tracer = yield* Effect.service(Tracer.Tracer);
      yield* Effect.gen(function* () {
        const operator = yield* Operator;
        // Fails the test with a defect if the call succeeds.
        const refusal = <A, E>(call: Effect.Effect<A, E>): Effect.Effect<E> =>
          call.pipe(Effect.flip, Effect.orDie);
        const refusals: ReadonlyArray<
          readonly [string, Effect.Effect<unknown>, Readonly<Record<string, string | number>>]
        > = [
          ["githubChanges", refusal(operator.githubChanges(runId)), { runId }],
          ["approve", refusal(operator.approve(runId)), { runId }],
          ["resetCycleBudget", refusal(operator.resetCycleBudget(askId)), { askId }],
          ["retry", refusal(operator.retry(runId)), { runId }],
          [
            "resolveFailure",
            refusal(operator.resolveFailure(runId, attemptId)),
            { runId, attemptId },
          ],
          [
            "applyCiLabels",
            refusal(operator.applyCiLabels(runId, attemptId)),
            { runId, attemptId },
          ],
          [
            "editAndRetry",
            refusal(operator.editAndRetry(runId, edit)),
            { runId, agent: edit.agent },
          ],
          ["retryWithCurrentAgent", refusal(operator.retryWithCurrentAgent(runId)), { runId }],
          ["runAgain", refusal(operator.runAgain(runId, edit)), { runId, agent: edit.agent }],
          [
            "intervene",
            refusal(operator.intervene(runId, intervention)),
            { runId, attemptId, action: "Steer" },
          ],
          ["cancel", refusal(operator.cancel(runId)), { runId }],
          ["runWorkerPreflight", refusal(operator.runWorkerPreflight(worker)), { worker }],
          ["discardLeftovers", refusal(operator.discardLeftovers(worker)), { worker }],
          ["checkGitHubAccess", refusal(operator.checkGitHubAccess), {}],
          ["githubAccess", refusal(operator.githubAccess), {}],
          [
            "moveBoardItem",
            refusal(operator.moveBoardItem(move)),
            { repository, item: move.item, lane: move.toLane },
          ],
          ["pause", refusal(operator.pause(loop)), { loop }],
          ["unpause", refusal(operator.unpause(loop)), { loop }],
        ];
        for (const [operation, call, ids] of refusals) {
          const refused = yield* call;
          assert.deepStrictEqual(refused, unavailable, operation);
          const span = spans.find(({ name }) => name === `Operator.${operation}`);
          assert(span !== undefined, `Operator.${operation} opened no span`);
          assert.deepStrictEqual(
            Object.fromEntries(Object.keys(ids).map((name) => [name, span.attributes.get(name)])),
            ids,
            operation,
          );
        }
        assert.deepStrictEqual(
          logs,
          refusals.map(([operation, , ids]) => [
            "Operator call refused; GitHub isn't connected",
            { operation, errorTag: "SecretsFileError", ...ids },
          ]),
        );
      }).pipe(
        Effect.withTracer(
          Tracer.make({
            span: (options) => {
              const span = tracer.span(options);
              spans.push(span);
              return span;
            },
          }),
        ),
        Effect.withLogger(
          Logger.make<unknown, void>(({ logLevel, message }) => {
            if (logLevel === "Info") logs.push(message);
          }),
        ),
        Effect.provide(setupLayer(dismissed, undone)),
      );
    }),
  );
});
