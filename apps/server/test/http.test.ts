import { webSecurityHeaders } from "@usine/web";
import { browserPage } from "./support/browser.ts";
import { fileURLToPath } from "node:url";
import { verifierChallenge } from "../src/auth/crypto.ts";
import { HttpServer } from "effect/http";
import { startupListener } from "../src/listener.ts";
import { testViewer } from "./support/viewer.ts";
import { runCan, stateView } from "./support/can.ts";
import { allowed, type Can, refused } from "@usine/core/can";
import { jsonKey } from "@usine/core/json-key";
import { webRequest } from "../../../tooling/test/http.mts";
import { StepOutputNotFoundError } from "@usine/orchestrator/operator";
import { RunSummaryView, AttemptSummaryView } from "@usine/api/run";
import { ChangeBus, changeBusLayer } from "@usine/core/changes";
import {
  administratorPermissions,
  permits,
  PermissionGrant,
  RequestPermissions,
  RoleBinding,
  InstanceScope,
  ProjectScope,
  GitHubUserId,
} from "@usine/core/access";
import { operatorPermissions, viewsPermissions } from "@usine/api/permissions";
import { DocumentationApi } from "@usine/api";
import { VersionsApi } from "@usine/api/versions";
import { installedApiVersion, versionRoutes } from "../src/versions.ts";
import { ProviderApi } from "@usine/api/providers";
import { SetupApi } from "@usine/api/setup";
import { Setup } from "../src/setup/control.ts";
import { AuthApi, OperationId } from "@usine/api/auth";
import { securityMiddleware } from "../src/security.ts";
import { registerSchema, unregisterSchema, validate } from "@hyperjump/json-schema/openapi-3-1";
import { operationPermission, operatorOpenApi, STALE_ON_EXTENSION } from "@usine/api/openapi";
import { versionReadPaths } from "@usine/api/permissions";
import { ProjectId } from "@usine/core/project";
import { OperationName, PluginName } from "@usine/core/plugin";
import { PluginOperations } from "@usine/orchestrator/plugins/operations";
import { type Action, Notice, OperationAction } from "@usine/core/display";
import { coreMessage } from "@usine/api/messages";
import { MessageCode } from "@usine/core/message";
import { Project } from "@usine/config/project";
import { authenticatedRoutes } from "../src/auth/http.ts";
import { RequestCredentialKind, RequestMember, RequestOperations } from "../src/auth/request.ts";
import { alice, authFixture, localSecret } from "./auth/fixture.ts";
import { UpgradeView } from "@usine/api/upgrade";
import { ServerUpgrades } from "../src/upgrade/control.ts";
import {
  AttentionKey,
  AttentionRevision,
  type AttentionAcknowledgement,
  AttentionAcknowledgements,
} from "@usine/engine/attention";
import { CurrentInstance } from "@usine/orchestrator/current-instance";
import { LoopRuntimeState } from "@usine/engine/loop-control";
import { Harness, BrainSpec, ModelId } from "@usine/core/agent/brain";
import { TokenCount } from "@usine/core/agent/session";
import { OperatorMessage, ParentTarget } from "@usine/core/attempt/channel";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
// Synchronous Node path callbacks retain the host platform’s path semantics.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { join, dirname, basename } from "node:path";
import { brotliCompressSync, brotliDecompressSync } from "node:zlib";
import {
  NodeHttpPlatform,
  NodeHttpServer,
  NodeFileSystem,
  NodePath,
  NodeServices,
} from "@effect/platform-node";
import { LoadedInstance } from "@usine/config/instance";
import { GitHubLabelName } from "@usine/core/label";
import { LaneName, StateLaneSource } from "@usine/config/board";
import { UsineConfig } from "@usine/config/factory";
import { AgentName } from "@usine/core/agent";
import { AttemptId, AttemptNumber, AttemptTask } from "@usine/core/attempt";
import {
  CycleBudgetAsk,
  CycleBudgetAskId,
  CycleCount,
  CycleLimit,
  LoopCycleCount,
} from "@usine/core/cycle-budget";
import { rawItemRef, ItemKey } from "@usine/core/item";
import { GitHubItemNumber } from "@usine/github/item";
import { LoopName } from "@usine/core/loop";
import { CommitSha, RepositoryName } from "@usine/core/repository";
import { OperatorLogin } from "@usine/core/operator";
import { EventId } from "@usine/core/event";
import { RunId } from "@usine/core/run";
import { RunAgain } from "@usine/core/run/again";
import { ApprovalSource } from "@usine/core/run/approval";
import { WorkerName } from "@usine/core/worker";
import {
  Claimed,
  LeftoversDiscardRejectedError,
  RunNotFoundError,
  RunOperationRejectedError,
  RunRetryBlockedError,
} from "@usine/engine/engine";
import { CycleBudgetResetRejectedError } from "@usine/engine/cycle-budget";
import { TranscriptSequence } from "@usine/engine/transcript";
import { GitHubItemNotFoundError } from "@usine/github/item-history";
import {
  LoopNotFoundError,
  BoardLaneReadOnlyError,
  BoardLaneNotFoundError,
  TranscriptAttemptNotFoundError,
  Operator,
  OperatorObservation,
  BackendUnavailableError,
  BoardItemNotFoundError,
  boardRunSummary,
  CiNotPassedError,
  ConfigurationEditor,
  configurationSummary,
  jsonBytes,
  MergeRefusedError,
  PAGE_BYTES,
  accessDenied,
  operationNotGranted,
} from "@usine/orchestrator/operator";
import {
  ApprovalNeed,
  CycleBudgetNeed,
  CycleBudgetResetView,
  type NeedView,
  RunFailureNeed,
  UnconfiguredWorkerNeed,
  WorkerPausedNeed,
} from "@usine/api/needs";
import {
  ApprovalView,
  AttemptGitHubChangesView,
  CommentedView,
  LabelRemovedView,
  RunGitHubChangesView,
  LocalWorkerAccess,
  EditAndRetry,
  SessionIntervention,
  InfraFailureView,
  RunBriefView,
  RunDetailView,
  RunDurationView,
  RunView,
  TaskUsageView,
  TextExcerptView,
} from "@usine/api/run";
import {
  LabelView,
  BoardLaneId,
  type BoardMove,
  BoardView,
  BoardItemLink,
  BoardTaskView,
  ReadOnlyBoardLaneView,
} from "@usine/api/board";
import {
  ColdTranscriptRequest,
  EarlierTranscriptRequest,
  FailedTranscriptView,
  TranscriptEventView,
  TranscriptPageCursor,
  TailTranscriptRequest,
  type TranscriptRequest,
} from "@usine/api/transcript";
import {
  DeskPage,
  DeskView,
  LoopPausedView,
  RepositoryPollView,
  ClosedRunView,
  CycleBudgetUsedUpView,
  RunFailedView,
  RunningAttemptView,
  StalledItemView,
} from "@usine/api/desk";
import {
  FactoryOverview,
  LoopView,
  NavigationView,
  OverviewSummaryView,
  ProjectBoardView,
  ProjectView,
  ReadyOverview,
} from "@usine/api/overview";
import {
  PullRequestMergeCheckView,
  type PullRequestMerge,
  TaskCommentView,
  TaskItemView,
  TaskLaneView,
  TaskPageView,
  TaskSummaryView,
  TaskView,
} from "@usine/api/task";
import {
  ConfigurationEntityView,
  ConfigurationRevisionDetailView,
  ConfigurationView,
  SettingsView,
  WorkerConfigurationView,
} from "@usine/api/configuration";
import {
  ConfigurationEntityId,
  ConfigurationEntityKey,
  ConfigurationRevisionNumber,
} from "@usine/config/configuration";
import { HeadMoved } from "@usine/core/merge";
import {
  NeedsAttentionView,
  OutcomeCountsView,
  RunStatisticsView,
  StatisticsView,
  type StatisticsWindow,
} from "@usine/api/statistics";
import { isApiError } from "@usine/api/errors";
import { OperatorApi } from "@usine/api/operator";
import { FileChanges } from "@usine/github/file-changes";
import { GitHubFiles } from "@usine/github/files";
import { TokenName } from "../src/auth/model.ts";
import {
  Clock,
  Context,
  DateTime,
  Effect,
  Layer,
  Option,
  Redacted,
  Schema,
  SchemaAST,
  FileSystem,
  Struct,
} from "effect";
import { HttpRouter, FetchHttpClient } from "effect/http";
import { HttpApiClient, type HttpApiEndpoint, type OpenApi } from "effect/http-api";
import { beforeAll, afterAll, assert, describe, it } from "@effect/vitest";
import { boundedDesk, overviewSummary, projectSummary, taskSummary } from "../src/changes/reads.ts";
import { Port, SERVER_HOST } from "../src/cli.ts";
import { apiRoutes, serverLayer, staticRoutes } from "../src/http.ts";
import { responseCompression } from "../src/compression.ts";
import { listenForStartup } from "../src/listener.ts";
import { apiCatalogs } from "./streams.ts";

/** The operator API routes, with the billing pools that the server provides. */
const operatorRoutes = apiRoutes.pipe(Layer.provide(apiCatalogs));

const runId = RunId.make("run-1");
const loopName = LoopName.make("review-issue");
const agentName = AgentName.make("developer");
const repositoryName = RepositoryName.make("basaltbytes/usine");
const config = Schema.decodeEffect(UsineConfig)({
  version: 1,
  repos: [{ name: "basaltbytes/usine" }],
});
const instance = Effect.gen(function* () {
  const fixtureConfig = yield* config;
  return LoadedInstance.make({
    config: fixtureConfig,
    agents: [],
    invalidAgents: [],
    loops: [],
    quarantinedLoops: [],
    warnings: [],
  });
});
const run = RunView.make({
  item: rawItemRef(ItemKey.make("issue:31")),
  agentBrain: BrainSpec.make({
    harness: Harness.make("codex"),
    model: ModelId.make("test-model"),
    effort: "high",
  }),
  id: runId,
  itemKey: ItemKey.make("issue:31"),
  loop: loopName,
  repository: repositoryName,
  agent: agentName,
  state: stateView("Waiting"),
  loopPaused: true,
  openedAt: "2026-09-01T12:00:00.000Z",
  closedAt: null,
  task: "Review issue 31.",
  attempts: [],
  approval: null,
  runAgain: null,
  resultMessage: null,
  pullRequestUrl: null,
  can: runCan(["approve"]),
});
const detail = RunDetailView.make({
  agentDefinitionChanged: false,
  sessionState: [],
  // An approved Run that the operator ran again, so the detail round trip includes both records.
  run: RunView.make({
    ...run,
    state: stateView("Queued"),
    can: runCan([]),
    runAgain: RunAgain.make({
      from: RunId.make("run-0"),
      requestedBy: Option.some(OperatorLogin.make("Philippe")),
    }),
    approval: ApprovalView.make({
      approvedAt: "2026-09-01T12:05:00.000Z",
      source: ApprovalSource.make({
        channel: "ui",
        approver: Option.some(OperatorLogin.make("Philippe")),
      }),
    }),
  }),
  eventDedupKey: "issue:31",
  eventPayload: { number: 31 },
  transcript: [
    TranscriptEventView.make({
      attemptId: AttemptId.make("attempt/1"),
      sequence: TranscriptSequence.make(7),
      receivedAt: "2026-09-01T12:00:00.000Z",
      direction: "outbound",
      payload: FailedTranscriptView.make({
        failure: InfraFailureView.make({ message: "Worker disconnected" }),
      }),
    }),
  ],
  earlierTranscript: [
    TranscriptPageCursor.make({
      attemptId: AttemptId.make("attempt/1"),
      before: TranscriptSequence.make(7),
    }),
  ],
});
const overview = ReadyOverview.make({
  projects: [
    ProjectView.make({
      id: ProjectId.make("workspace"),
      name: "Workspace",
      repositories: [repositoryName],
      repository: repositoryName,
      status: "needs-you",
      runs: [
        RunSummaryView.make({
          ...run,
          attempts: run.attempts.map((attempt) => AttemptSummaryView.make(attempt)),
        }),
      ],
      board: BoardView.make({ failures: [], lanes: [] }),
      labels: [],
      preflightFindings: [],
      can: {
        createEntity: { loop: allowed, label: allowed },
        converse: refused(coreMessage("auth.member_required", { action: "converse" })),
      },
    }),
  ],
  // The entries that the server answers for a request without a member.
  loops: [
    LoopView.make({
      name: loopName,
      trigger: "github.issue",
      agent: agentName,
      paused: true,
      can: {
        pause: refused(coreMessage("usine.loop_paused", { loop: loopName })),
        unpause: allowed,
      },
    }),
  ],
  needsYou: [
    ApprovalNeed.make({
      id: `approval:${runId}`,
      repository: repositoryName,
      runId,
      loop: loopName,
      item: null,
      attention: AttentionKey.make({
        id: `approval:${runId}`,
        revision: AttentionRevision.make("approval"),
      }),
      can: { dismissNeed: allowed, undoDismissNeed: allowed, approve: allowed, cancel: allowed },
      projects: [ProjectId.make("workspace")],
      notice: Notice.make({
        code: MessageCode.make("run.approval_needed"),
        data: { loop: loopName },
        severity: "information",
        title: `${loopName}: approval needed`,
        message: "Open the run for the task text",
        // The button that the server draws for a caller without a member.
        actions: [
          OperationAction.make({
            label: "Approve",
            operation: OperationName.make("usine.approve"),
            parameters: { runId },
            repository: Option.none(),
            confirm: false,
            can: refused(coreMessage("auth.member_required", { action: "call_operation" })),
          }),
        ],
      }),
    }),
  ],
  webPages: "essential",
});
const githubChanges = RunGitHubChangesView.make({
  attempts: [
    AttemptGitHubChangesView.make({
      attemptId: AttemptId.make("attempt/1"),
      changes: [
        LabelRemovedView.make({
          at: "2026-10-15T19:55:11.000Z",
          label: LabelView.make({
            name: GitHubLabelName.make("agent-in-progress"),
            color: "fbca04",
            description: "An usine development run is working this issue",
          }),
        }),
        CommentedView.make({
          at: "2026-10-15T19:55:08.000Z",
          url: "https://github.com/basaltbytes/usine/issues/247#issuecomment-6201011438",
        }),
      ],
    }),
  ],
});
const task = TaskView.make({
  repository: repositoryName,
  number: GitHubItemNumber.make(31),
  title: "Review issue 31",
  current: run.itemKey,
  lane: TaskLaneView.make({
    id: BoardLaneId.make("authored:Review"),
    name: LaneName.make("Review"),
  }),
  needsYou: true,
  items: [
    TaskItemView.make({
      itemKey: run.itemKey,
      kind: "issue",
      number: GitHubItemNumber.make(31),
      title: "Review issue 31",
      url: "https://github.com/basaltbytes/usine/issues/31",
      state: "issue-open",
      labels: [GitHubLabelName.make("review")],
      conflicting: false,
    }),
  ],
  runs: [
    RunSummaryView.make({
      ...run,
      attempts: run.attempts.map((attempt) => AttemptSummaryView.make(attempt)),
    }),
  ],
  runsTotal: 1,
  comments: [
    TaskCommentView.make({
      runId,
      kind: "issue-comment",
      url: "https://github.com/basaltbytes/usine/issues/31#issuecomment-1",
      postedAt: "2026-09-01T12:20:00.000Z",
      attemptEndedAt: "2026-09-01T12:30:00.000Z",
    }),
  ],
  attemptChanges: [],
  runLanes: [],
  outputs: [],
});
const taskSummaryView = TaskSummaryView.make(
  Struct.omit(task, ["comments", "attemptChanges", "runLanes", "outputs"]),
);
const desk = DeskView.make({
  running: [],
  notMoving: [],
  lastOutcomes: [],
  workers: [],
  polls: [RepositoryPollView.make({ repository: repositoryName, polledAt: null })],
});
const statisticsOf = (window: StatisticsWindow) =>
  StatisticsView.make({
    window,
    from: "2026-09-01T00:00:00.000Z",
    to: "2026-09-01T12:00:00.000Z",
    bucket: "day",
    loops: [],
    tasks: [],
    medianMillis: null,
    periods: [],
    firstTimeRight: 0,
    operatorActions: 0,
    time: null,
    tokens: null,
    untimed: null,
    unmetered: 0,
  });
const runStatisticsOf = (window: StatisticsWindow) =>
  RunStatisticsView.make({
    window,
    from: "2026-09-01T00:00:00.000Z",
    to: "2026-09-01T12:00:00.000Z",
    bucket: "day",
    runs: OutcomeCountsView.make({ succeeded: 0, failed: 0, canceled: 0 }),
    runTime: null,
    attemptTime: null,
    unmeasuredAttempts: 0,
    throughput: [],
    loops: [],
    agents: [],
    brains: [],
    queueWait: [],
    attemptsPerRun: [],
    utilization: [],
    needsAttention: NeedsAttentionView.make({
      approvals: 0,
      failures: 0,
      periods: [],
      approvalWait: null,
      retryWait: null,
      resolutionWait: null,
      failureWait: null,
    }),
  });
const configurationView = ConfigurationView.make({
  projects: [
    Project.make({
      id: ProjectId.make("workspace"),
      name: "Workspace",
      repositories: [repositoryName],
    }),
  ],
  loops: [],
  quarantinedLoops: [],
  agents: [],
  invalidAgents: [],
  workers: [
    WorkerConfigurationView.make({
      name: WorkerName.make("local"),
      kind: "local",
      maxConcurrentAttempts: 1,
      destination: null,
      port: null,
      identityFile: null,
      root: null,
      gateway: null,
      container: null,
      slots: null,
      prerequisites: null,
      harnesses: [],
      can: { runPreflight: allowed },
    }),
  ],
  removedWorkers: [],
  repositories: [],
  settings: SettingsView.make({
    ciPollInterval: 60,
    maxChildren: 4,
    maxAttemptMinutes: null,
    maxAttemptTokens: null,
    maxBackgroundWaitMinutes: null,
    allowUsageCredits: false,
    outputRetentionDays: null,
    webPages: "all",
    supervisorPlacement: "container",
    supervisor: null,
    operator: null,
    lastHintAt: null,
    tracing: null,
  }),
});
const observation: OperatorObservation["Service"] = {
  overview: Effect.succeed(overview),
  viewer: (caller) =>
    Effect.gen(function* () {
      const grants = yield* RequestPermissions;
      return {
        ...caller,
        grants,
        instance: yield* Effect.orDie(instance),
        pluginOperations: new Map(),
      };
    }),
  desk: Effect.succeed(desk),
  statistics: (window) => Effect.succeed(statisticsOf(window)),
  runStatistics: (window) => Effect.succeed(runStatisticsOf(window)),
  detail: () => Effect.succeed(detail),
  brief: () => Effect.die("unused"),
  runText: () => Effect.die("unused"),
  transcriptPage: () => Effect.die("unused"),
  runOutput: (runId, output) => Effect.fail(StepOutputNotFoundError.make({ runId, output })),
  walkthroughReview: (runId, output) =>
    Effect.fail(StepOutputNotFoundError.make({ runId, output })),
  saveWalkthroughReview: (runId, output) =>
    Effect.fail(StepOutputNotFoundError.make({ runId, output })),
  taskSummary: () => Effect.succeed(taskSummaryView),
  task: () => Effect.succeed(task),
  item: (repository, item) => Effect.fail(BoardItemNotFoundError.make({ repository, item })),
  configuration: Effect.succeed(configurationView),
  plugins: Effect.die("unused"),
  agents: Effect.succeed([]),
};
const dismissed: Array<AttentionAcknowledgement> = [];
const makeBackend = Effect.map(instance, (fixtureInstance) =>
  Operator.setup("SecretsFileError").pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(OperatorObservation, observation),
        Layer.mock(CurrentInstance)({ get: Effect.succeed(fixtureInstance) }),
        Layer.succeed(AttentionAcknowledgements, {
          list: Effect.succeed(dismissed),
          prune: () => Effect.die("unused"),
          dismiss: (acknowledgement) =>
            Effect.sync(() => {
              dismissed.push(acknowledgement);
            }),
          undo: (key) =>
            Effect.sync(() => {
              const index = dismissed.findIndex(
                (entry) => entry.id === key.id && entry.revision === key.revision,
              );
              if (index >= 0) dismissed.splice(index, 1);
            }),
        }),
      ),
    ),
  ),
);
const makeApp = (backend: Effect.Success<typeof makeBackend>) =>
  HttpRouter.toWebHandler(
    Layer.merge(operatorRoutes, responseCompression).pipe(HttpRouter.provideRequest(backend)),
    { disableLogger: true },
  );

let backend: Effect.Success<typeof makeBackend>;
let app: ReturnType<typeof makeApp>;
beforeAll(() =>
  Effect.runPromise(
    Effect.gen(function* () {
      backend = yield* makeBackend;
      app = makeApp(backend);
    }),
  ),
);

afterAll(() => app.dispose());

it.live(
  "publishes a valid OpenAPI document for every API route and protects non-public routes",
  () =>
    Effect.gen(function* () {
      const fixtureBackend = backend;
      const services = yield* authFixture();
      const auth = authenticatedRoutes(services);
      const setup = Layer.succeed(Setup, {
        running: false,
        status: Effect.die("unused"),
        activate: Effect.die("unused"),
        changed: Effect.never,
        chooseIdentity: () => Effect.die("unused"),
        begin: () => Effect.die("unused"),
        prepared: () => Effect.succeedNone,
        exchange: () => Effect.die("unused"),
        replaceApp: Effect.die("unused"),
        restore: () => Effect.die("unused"),
      });
      const secured = HttpRouter.toWebHandler(
        Layer.mergeAll(
          operatorRoutes.pipe(Layer.provide(auth.guard.layer)),
          auth.routes,
          versionRoutes.pipe(Layer.provide(NodeServices.layer)),
          securityMiddleware(services.authentication),
        ).pipe(HttpRouter.provideRequest(Layer.merge(fixtureBackend, setup))),
        { disableLogger: true },
      );
      yield* Effect.addFinalizer(() => Effect.promise(() => secured.dispose()));
      const authorizedRead = yield* Effect.promise(() =>
        secured.handler(
          new Request("http://127.0.0.1/api/overview", {
            headers: { authorization: `Bearer ${localSecret}` },
          }),
        ),
      );
      assert.equal(authorizedRead.headers.get("cache-control"), "private, no-cache");
      const validator = authorizedRead.headers.get("etag");
      assert(validator !== null);
      const unauthorizedRead = yield* Effect.promise(() =>
        secured.handler(
          new Request("http://127.0.0.1/api/overview", {
            headers: { "if-none-match": validator },
          }),
        ),
      );
      assert.equal(unauthorizedRead.status, 401);
      const sessionRead = yield* Effect.promise(() =>
        secured.handler(
          new Request("http://127.0.0.1/api/auth/session", {
            headers: { authorization: `Bearer ${localSecret}` },
          }),
        ),
      );
      assert.equal(sessionRead.headers.get("cache-control"), "no-store");
      assert.equal(sessionRead.headers.get("etag"), null);
      const publicRoutes = new Set([
        "GET /api/health",
        "GET /api/version",
        "GET /api/versions",
        "GET /api/ready",
        "GET /api/openapi.json",
        "GET /api/auth/info",
        "GET /api/auth/github",
        "GET /api/auth/callback",
        "GET /api/setup/callback",
        "GET /api/setup/app/start",
        "GET /api/auth/app/authorize",
        "POST /api/auth/app/requests",
        "POST /api/auth/app/authorize/sign-in",
        "POST /api/auth/app/authorize",
        "POST /api/auth/app/token",
        "POST /api/auth/device",
        "POST /api/auth/device/poll",
        "POST /api/auth/link/consume",
      ]);
      const endpoints = [
        ...Object.values(OperatorApi.groups).flatMap((group) => Object.values(group.endpoints)),
        ...Object.values(AuthApi.endpoints),
        ...Object.values(DocumentationApi.endpoints),
        ...Object.values(VersionsApi.endpoints),
        ...Object.values(SetupApi.endpoints),
        ...Object.values(ProviderApi.endpoints),
      ];
      const response = yield* Effect.promise(() =>
        secured.handler(new Request("http://127.0.0.1/api/openapi.json")),
      );
      assert.equal(response.status, 200);
      assert.include(response.headers.get("content-type"), "application/json");
      const document = yield* Effect.promise(() => response.json());
      const validation = yield* Effect.promise(() =>
        validate("https://spec.openapis.org/oas/3.1/schema-base", document, "BASIC"),
      );
      const decodedValue1 = jsonKey(validation);
      assert.isTrue(validation.valid, decodedValue1);
      // The served document is the one that the installed @usine/api builds, at its version.
      const version = yield* installedApiVersion().pipe(Effect.provide(NodeServices.layer));
      const generated = operatorOpenApi(version);
      assert.deepEqual(document, generated);
      assert.strictEqual(generated.info.version, version);
      const methods = [
        "get",
        "put",
        "post",
        "delete",
        "options",
        "head",
        "patch",
        "trace",
      ] as const;
      const documentedRoutes = Object.entries(generated.paths).flatMap(([path, item]) =>
        methods.flatMap((method) => {
          const operation = item[method];
          if (operation === undefined) return [];
          assert.property(operation, "summary", `${method} ${path}`);
          assert.property(operation, "description", `${method} ${path}`);
          assert.isTrue(Option.isSome(operationPermission(operation)), `${method} ${path}`);
          if (method === "get") assert.property(operation, STALE_ON_EXTENSION, `${method} ${path}`);
          else assert.notProperty(operation, STALE_ON_EXTENSION, `${method} ${path}`);
          return [`${method.toUpperCase()} ${path}`];
        }),
      );
      assert.sameMembers(
        documentedRoutes,
        endpoints.map(({ method, path }) => `${method} ${path.replace(/:([^/]+)/gu, "{$1}")}`),
      );
      assert.deepEqual(generated.paths["/api/openapi.json"]?.get?.security, []);
      assert.deepEqual(generated.paths["/api/version"]?.get?.security, []);
      assert.deepEqual(generated.paths["/api/ready"]?.get?.security, []);
      assert.deepEqual(generated.paths["/api/setup/callback"]?.get?.security, []);
      const approve = generated.paths["/api/runs/{runId}/approve"]?.post;
      const createToken = generated.paths["/api/tokens"]?.post;
      assert.deepEqual(approve && operationPermission(approve), Option.some("operate"));
      assert.deepEqual(createToken && operationPermission(createToken), Option.some("tokens"));
      const staleOnOf = (operation: OpenApi.OpenAPISpecOperation | undefined) =>
        Object.entries(operation ?? {}).find(([key]) => key === STALE_ON_EXTENSION)?.[1];
      assert.deepEqual(
        generated.paths["/api/runs/{runId}"]?.get?.parameters?.map(({ name }) => name),
        ["runId"],
      );
      assert.deepEqual(staleOnOf(generated.paths["/api/runs/{runId}"]?.get), {
        on: [{ kind: "run", param: "runId" }, { kind: "configuration" }],
        utcDayRollover: false,
      });
      assert.deepEqual(staleOnOf(generated.paths["/api/auth/session"]?.get), {
        on: [{ kind: "configuration" }],
        utcDayRollover: false,
      });
      const overviewStaleness = {
        on: [{ kind: "project" }, { kind: "configuration" }, { kind: "navigation" }],
        utcDayRollover: false,
      };
      assert.deepEqual(staleOnOf(generated.paths["/api/overview"]?.get), overviewStaleness);
      assert.deepEqual(staleOnOf(generated.paths["/api/views/overview"]?.get), overviewStaleness);
      assert.deepEqual(staleOnOf(generated.paths["/api/views/navigation"]?.get), {
        on: [{ kind: "navigation" }, { kind: "configuration" }],
        utcDayRollover: false,
      });
      assert.deepEqual(staleOnOf(generated.paths["/api/views/attention"]?.get), {
        on: [{ kind: "attention" }],
        utcDayRollover: false,
      });
      assert.deepEqual(generated.paths["/api/overview"]?.get?.security, [
        { bearer: [] },
        { session: [] },
      ]);
      const schemaId = "https://usine.example/openapi-test";
      registerSchema(document, schemaId, "https://spec.openapis.org/oas/3.1/dialect/base");
      yield* Effect.addFinalizer(() => Effect.sync(() => unregisterSchema(schemaId)));
      const currentLink = yield* services.authentication.link;
      const link = new URL(currentLink);
      const session = yield* services.authentication.consumeLink(
        new URLSearchParams(link.hash.slice(1)).get("link") ?? "",
        Option.none(),
      );
      for (const endpoint of endpoints) {
        const path = endpoint.path.replace(/:[^/]+/gu, "test");
        const schemaPath = encodeURIComponent(
          endpoint.path.replace(/:([^/]+)/gu, "{$1}").replaceAll("/", "~1"),
        );
        const responseSchema = `${schemaId}#/paths/${schemaPath}/${endpoint.method.toLowerCase()}/responses/403/content/application~1json/schema`;
        const refused = yield* Effect.promise(() =>
          secured.handler(
            new Request(`http://127.0.0.1${path}`, {
              method: endpoint.method,
              headers: {
                origin: "https://unknown.example",
                authorization: `Bearer ${localSecret}`,
              },
            }),
          ),
        );
        assert.equal(refused.status, 403);
        const refusedBody = yield* Effect.promise(() => refused.json());
        const refusedValidation = yield* Effect.promise(() =>
          validate(responseSchema, refusedBody),
        );
        assert.isTrue(
          refusedValidation.valid,
          `${endpoint.method} ${path}: ${jsonKey(refusedBody)}`,
        );
        // Every route but the version reads refuses another version, with the body it documents.
        const mismatched = yield* Effect.promise(() =>
          secured.handler(
            new Request(`http://127.0.0.1${path}`, {
              method: endpoint.method,
              headers: { "x-usine-api-version": "0.0.1-other" },
            }),
          ),
        );
        if (versionReadPaths.has(endpoint.path))
          assert.notEqual(mismatched.status, 426, `${endpoint.method} ${path}`);
        else {
          assert.equal(mismatched.status, 426, `${endpoint.method} ${path}`);
          const mismatchedBody = yield* Effect.promise(() => mismatched.json());
          const mismatchedValidation = yield* Effect.promise(() =>
            validate(responseSchema.replace("/responses/403/", "/responses/426/"), mismatchedBody),
          );
          assert.isTrue(
            mismatchedValidation.valid,
            `${endpoint.method} ${path}: ${jsonKey(mismatchedBody)}`,
          );
        }
        if (publicRoutes.has(`${endpoint.method} ${endpoint.path}`)) continue;
        for (const spelling of [
          path,
          path.replace("/api/", "/API/"),
          `/${path}`,
          path.replace("/api/", "/%61pi/"),
        ]) {
          const response = yield* Effect.promise(() =>
            secured.handler(
              new Request(`http://127.0.0.1${spelling}`, {
                method: endpoint.method,
                headers: { "x-forwarded-for": "127.0.0.1" },
              }),
            ),
          );
          assert.equal(response.status, 401, `${endpoint.method} ${spelling}`);
        }
        if (endpoint.method !== "GET") {
          for (const csrf of [undefined, "stale-csrf"]) {
            const headers = new Headers({
              cookie: `usine_session=${Redacted.value(session.secret)}`,
            });
            if (csrf !== undefined) headers.set("x-usine-csrf", csrf);
            const response = yield* Effect.promise(() =>
              secured.handler(
                new Request(`http://127.0.0.1${path}`, {
                  method: endpoint.method,
                  headers,
                }),
              ),
            );
            assert.equal(response.status, 403);
            const body = yield* Effect.promise(() => response.json());
            const result = yield* Effect.promise(() => validate(responseSchema, body));
            assert.isTrue(result.valid, `${endpoint.method} ${path}: ${jsonKey(body)}`);
          }
        }
      }
      const forbiddenSchema = `${schemaId}#/paths/~1api~1runs~1%7BrunId%7D~1cancel/post/responses/403/content/application~1json/schema`;
      const crossSite = yield* Effect.promise(() =>
        validate(forbiddenSchema, {
          code: "auth.cross_site_request",
          data: { reason: "origin" },
          message: "Cross-site requests aren't allowed.",
        }),
      );
      assert.isTrue(crossSite.valid);
    }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer)),
  // It requests every route up to seven times and validates each refusal against the document:
  // about 0.5 s alone, and more than vitest's 5 s default in a full run on a loaded machine.
  { timeout: 30_000 },
);

const operatorReads = Object.entries(operatorPermissions).flatMap(([operation, permission]) =>
  permission === "read" ? [OperationId.make(`operator.${operation}`)] : [],
);

it.live(
  "admits each view with only the read it replaces and refuses it with every other operator read",
  () =>
    Effect.gen(function* () {
      const services = yield* authFixture();
      const base = CommitSha.make("a".repeat(40));
      const head = CommitSha.make("b".repeat(40));
      const files = Layer.mock(GitHubFiles)({
        read: () =>
          Effect.succeed(FileChanges.make({ base, head, files: [], filesTruncated: false })),
      });
      const guarded = HttpRouter.toWebHandler(
        operatorRoutes.pipe(
          Layer.provide(authenticatedRoutes(services).guard.layer),
          HttpRouter.provideRequest(Layer.merge(backend, files)),
        ),
        { disableLogger: true },
      );
      yield* Effect.addFinalizer(() => Effect.promise(() => guarded.dispose()));
      const currentLink = yield* services.authentication.link;
      const link = new URL(currentLink);
      const browser = yield* services.authentication.consumeLink(
        new URLSearchParams(link.hash.slice(1)).get("link") ?? "",
        Option.none(),
      );
      const device = (operations: ReadonlyArray<OperationId>) =>
        services.authentication
          .createToken(Redacted.value(browser.secret), {
            name: TokenName.make("Agent"),
            scopes: administratorPermissions,
            operations: Option.some(operations),
            expiresAt: Option.none(),
          })
          .pipe(Effect.map(({ secret }) => Redacted.value(secret)));
      // Returns the status and, for a refusal by the operation ceiling, the operation it names.
      const outcome = (token: string, path: string) =>
        Effect.gen(function* () {
          const response = yield* Effect.promise(() =>
            guarded.handler(
              new Request(`http://localhost${path}`, {
                headers: { authorization: `Bearer ${token}` },
              }),
            ),
          );
          const text = yield* Effect.promise(() => response.text());
          // A view's `can` entries quote the ceiling's refusals too, so only a 403 is read.
          const refused =
            response.status === 403
              ? /This token can(?:not|'t) call ([a-zA-Z.]+)\./u.exec(text)?.[1]
              : undefined;
          return refused === undefined ? response.status : `${response.status} ${refused}`;
        });
      const files42 = `/api/views/projects/workspace/pull-requests/${encodeURIComponent(repositoryName)}/42/files`;
      const paths = {
        "views.navigation": { path: "/api/views/navigation", read: "operator.overview" },
        "views.attention": { path: "/api/views/attention", read: "operator.overview" },
        "views.overview": { path: "/api/views/overview", read: "operator.overview" },
        "views.projectBoard": {
          path: "/api/views/projects/workspace/board",
          read: "operator.project",
        },
        "views.project": { path: "/api/views/projects/workspace", read: "operator.project" },
        "views.taskPage": { path: `/api/views/tasks/${repositoryName}/31`, read: "operator.task" },
        "views.taskHistory": {
          path: `/api/views/tasks/${repositoryName}/31/history`,
          read: "operator.task",
        },
        "views.pullRequestFiles": {
          path: `${files42}?scope=PullRequestFiles&base=${base}&head=${head}`,
          read: "operator.pullRequestFiles",
        },
        "views.run": { path: `/api/views/runs/${runId}`, read: "operator.detail" },
        "views.configuration": { path: "/api/views/configuration", read: "operator.configuration" },
        "views.desk": { path: "/api/views/desk", read: "operator.desk" },
      } satisfies Record<
        `views.${keyof typeof viewsPermissions}`,
        { path: string; read: `operator.${keyof typeof operatorPermissions}` }
      >;
      for (const [view, { path, read }] of Object.entries(paths)) {
        const required = OperationId.make(read);
        const admitting = yield* device([required]);
        const admitted = yield* outcome(admitting, path);
        assert.strictEqual(admitted, 200, `${read} reads ${view}`);
        const other = yield* device(operatorReads.filter((operation) => operation !== required));
        const refused = yield* outcome(other, path);
        assert.strictEqual(refused, `403 ${view}`, `${view} without ${read}`);
      }
    }).pipe(Effect.scoped),
);

it("keeps the newest desk entries that fit one page and counts the ones it leaves out", () => {
  const closed = ClosedRunView.make({
    run: RunSummaryView.make({
      ...run,
      attempts: run.attempts.map((attempt) => AttemptSummaryView.make(attempt)),
    }),
    item: null,
    closedAt: "2026-09-01T12:30:00.000Z",
  });
  const full = DeskView.make({ ...desk, lastOutcomes: Array.from({ length: 200 }, () => closed) });
  assert.isAbove(jsonBytes(full), PAGE_BYTES);

  const bounded = boundedDesk(full);

  assert.isAtMost(jsonBytes(bounded), PAGE_BYTES);
  assert.isAbove(bounded.lastOutcomes.length, 0);
  assert.deepStrictEqual(bounded.omitted, {
    running: 0,
    notMoving: 0,
    lastOutcomes: 200 - bounded.lastOutcomes.length,
  });
  assert.deepStrictEqual(bounded.polls, desk.polls);
  assert.deepStrictEqual(
    boundedDesk(desk),
    DeskPage.make({ ...desk, omitted: { running: 0, notMoving: 0, lastOutcomes: 0 } }),
  );
});

describe("operator HTTP API", () => {
  it.live("reports the running release and validates upgrade requests before accepting them", () =>
    Effect.gen(function* () {
      const requested: Array<string> = [];
      const upgradeBackend = Layer.succeed(ServerUpgrades, {
        cancel: Effect.sync(() => {
          requested.push("cancel");
        }),
        polling: Effect.never,
        status: Effect.succeed(
          UpgradeView.make({
            running: "1.0.0",
            channel: "next",
            mode: "propose",
            supported: true,
            available: null,
            phase: "idle",
            message: null,
            outcome: null,
          }),
        ),
        request: (input) =>
          Effect.sync(() => {
            requested.push(input.timing);
          }),
      });
      const auth = yield* authFixture().pipe(Effect.scoped);
      const upgradeApp = HttpRouter.toWebHandler(
        operatorRoutes.pipe(
          Layer.provide(authenticatedRoutes(auth).guard.layer),
          HttpRouter.provideRequest(Layer.merge(backend, upgradeBackend)),
        ),
        { disableLogger: true },
      );
      const authorization = { authorization: `Bearer ${localSecret}` };
      try {
        for (const path of ["/api/version", "/API/version", "//api/version", "/%61pi/version"]) {
          const version = yield* Effect.promise(() =>
            upgradeApp.handler(new Request(`http://localhost${path}`)),
          );
          assert.strictEqual(version.status, 200);
          const actual1 = yield* Effect.promise(() => version.json());
          assert.strictEqual(actual1, "1.0.0");
        }
        const status = yield* Effect.promise(() =>
          upgradeApp.handler(
            new Request("http://localhost/api/upgrade", { headers: authorization }),
          ),
        );
        const actual2 = yield* Effect.promise(() => status.json());
        assert.strictEqual(
          (yield* Schema.decodeUnknownEffect(UpgradeView)(actual2)).channel,
          "next",
        );
        const invalid = yield* Effect.promise(() =>
          upgradeApp.handler(
            new Request("http://localhost/api/upgrade", {
              headers: authorization,
              method: "POST",
              body: jsonKey({ timing: "tomorrow" }),
            }),
          ),
        );
        assert.strictEqual(invalid.status, 400);
        const invalidVersion = yield* Effect.promise(() =>
          upgradeApp.handler(
            new Request("http://localhost/api/upgrade", {
              headers: authorization,
              method: "POST",
              body: jsonKey({ timing: "now", version: "1.0.0-01" }),
            }),
          ),
        );
        assert.strictEqual(invalidVersion.status, 400);

        assert.deepStrictEqual(requested, []);
        const accepted = yield* Effect.promise(() =>
          upgradeApp.handler(
            new Request("http://localhost/api/upgrade", {
              headers: authorization,
              method: "POST",
              body: jsonKey({ timing: "idle" }),
            }),
          ),
        );
        assert.strictEqual(accepted.status, 200);
        assert.deepStrictEqual(requested, ["idle"]);
        const canceled = yield* Effect.promise(() =>
          upgradeApp.handler(
            new Request("http://localhost/api/upgrade", {
              headers: authorization,
              method: "DELETE",
            }),
          ),
        );
        assert.strictEqual(canceled.status, 200);
        assert.deepStrictEqual(requested, ["idle", "cancel"]);
      } finally {
        yield* Effect.promise(() => upgradeApp.dispose());
      }
    }),
  );

  it.live(
    "records dismissals and undo during setup without accepting client-supplied operator identity",
    () =>
      Effect.gen(function* () {
        const payload = { id: "config-file:loop", revision: "invalid agent" };
        const send = (path: string, body: Schema.Json) =>
          app.handler(
            new Request(`http://localhost/api/attention/${path}`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: jsonKey(body),
            }),
          );
        const invalid = yield* Effect.promise(() =>
          send("dismiss", { ...payload, dismissedBy: "someone-else" }),
        );
        assert.strictEqual(invalid.status, 400);
        assert.strictEqual(dismissed.length, 0);
        const response = yield* Effect.promise(() => send("dismiss", payload));
        assert.strictEqual(response.status, 200);
        const saved = dismissed[0];
        assert(saved !== undefined);
        assert.strictEqual(saved.id, payload.id);
        assert.strictEqual(saved.revision, payload.revision);
        assert.deepStrictEqual(saved.dismissedBy, (yield* instance).config.operator);
        assert(DateTime.toEpochMillis(saved.dismissedAt) > 0);
        const undo = yield* Effect.promise(() => send("undo", payload));
        assert.strictEqual(undo.status, 200);
        assert.strictEqual(dismissed.length, 0);
      }),
  );

  it.live(
    "preserves durable observation in needs-setup mode while intervention remains unavailable",
    () =>
      Effect.gen(function* () {
        const response = yield* Effect.promise(() =>
          app.handler(new Request("http://localhost/api/views/overview")),
        );
        assert.strictEqual(response.status, 200);
        const actual3 = yield* Effect.promise(() => response.json());
        const body = yield* Schema.decodeUnknownEffect(FactoryOverview)(actual3);
        assert.strictEqual(body._tag, "NeedsSetup");
        assert.strictEqual(body.projects[0]?.runs?.[0]?.id, runId);
        assert.strictEqual(body.loops[0]?.paused, true);
        const summaryResponse = yield* Effect.promise(() =>
          app.handler(new Request("http://localhost/api/overview")),
        );
        const summaryJson = yield* Effect.promise(() => summaryResponse.json());
        const summary = yield* Schema.decodeUnknownEffect(OverviewSummaryView)(summaryJson);
        assert.strictEqual(summary._tag, "NeedsSetup");
        assert.notProperty(summaryJson.projects[0], "runs");
        assert.notProperty(summaryJson.projects[0], "labels");
        assert.deepStrictEqual(summary.needsYou, body.needsYou);

        const deskResponse = yield* Effect.promise(() =>
          app.handler(new Request("http://localhost/api/desk")),
        );
        assert.strictEqual(deskResponse.status, 200);
        const actual4 = yield* Effect.promise(() => deskResponse.json());
        const deskBody = yield* Schema.decodeUnknownEffect(DeskView)(actual4);
        assert.deepStrictEqual(
          deskBody.polls.map(({ polledAt }) => polledAt),
          [null],
        );

        const runResponse = yield* Effect.promise(() =>
          app.handler(new Request(`http://localhost/api/views/runs/${runId}`)),
        );
        assert.strictEqual(runResponse.status, 200);
        assert.strictEqual(
          (yield* Effect.promise(() => runResponse.json())).eventDedupKey,
          "issue:31",
        );

        const taskResponse = yield* Effect.promise(() =>
          app.handler(new Request("http://localhost/api/views/tasks/basaltbytes/usine/31/history")),
        );
        assert.strictEqual(taskResponse.status, 200);
        const actual5 = yield* Effect.promise(() => taskResponse.json());
        const actual28 = yield* Schema.decodeUnknownEffect(TaskView)(actual5);
        assert.deepStrictEqual(actual28, task);
        const taskSummaryResponse = yield* Effect.promise(() =>
          app.handler(new Request("http://localhost/api/projects/basaltbytes/usine/tasks/31")),
        );
        const taskSummaryJson = yield* Effect.promise(() => taskSummaryResponse.json());
        const taskSummary = yield* Schema.decodeUnknownEffect(TaskSummaryView)(taskSummaryJson);
        assert.notProperty(taskSummaryJson, "comments");
        assert.notProperty(taskSummaryJson, "attemptChanges");
        assert.strictEqual(taskSummary.runsTotal, 1);
        assert.deepStrictEqual(taskSummary.runs, task.runs);

        for (const [search, window] of [
          ["?window=7d", "7d"],
          ["", "30d"],
          ["?window=all&window=7d", "all"],
        ] as const) {
          const statisticsResponse = yield* Effect.promise(() =>
            app.handler(new Request(`http://localhost/api/statistics${search}`)),
          );
          assert.strictEqual(statisticsResponse.status, 200, search);
          const actual6 = yield* Effect.promise(() => statisticsResponse.json());
          assert.strictEqual(
            (yield* Schema.decodeUnknownEffect(StatisticsView)(actual6)).window,
            window,
          );
          const runStatisticsResponse = yield* Effect.promise(() =>
            app.handler(new Request(`http://localhost/api/statistics/runs${search}`)),
          );
          assert.strictEqual(runStatisticsResponse.status, 200, search);
          const actual7 = yield* Effect.promise(() => runStatisticsResponse.json());
          assert.strictEqual(
            (yield* Schema.decodeUnknownEffect(RunStatisticsView)(actual7)).window,
            window,
          );
        }
        const unknownWindow = yield* Effect.promise(() =>
          app.handler(new Request("http://localhost/api/statistics?window=90d")),
        );
        assert.strictEqual(unknownWindow.status, 400);

        for (const search of [
          "after=2&after=0",
          "attempt=a&attempt=b&before=2",
          "after=2&unrelated=x",
        ]) {
          const repeated = yield* Effect.promise(() =>
            app.handler(new Request(`http://localhost/api/views/runs/${runId}?${search}`)),
          );
          assert.strictEqual(repeated.status, 200, search);
        }
        const action = yield* Effect.promise(() =>
          app.handler(
            new Request(`http://localhost/api/runs/${runId}/approve`, { method: "POST" }),
          ),
        );
        assert.strictEqual(action.status, 503);
        const actual8 = yield* Effect.promise(() => action.json());
        assert.deepStrictEqual(actual8, {
          code: "usine.unavailable",
          data: { feature: "operator_actions" },
          message: "GitHub isn't connected. Finish setup to use operator actions.",
        });

        const configurationResponse = yield* Effect.promise(() =>
          app.handler(new Request("http://localhost/api/views/configuration")),
        );
        assert.strictEqual(configurationResponse.status, 200);
        const actual9 = yield* Effect.promise(() => configurationResponse.json());
        const actual29 = yield* Schema.decodeUnknownEffect(ConfigurationView)(actual9);
        assert.deepStrictEqual(actual29, configurationView);

        const invalidCursor = yield* Effect.promise(() =>
          app.handler(new Request(`http://localhost/api/views/runs/${runId}?after=0`)),
        );
        assert.strictEqual(invalidCursor.status, 400);
        assert.strictEqual(
          (yield* Effect.promise(() => invalidCursor.json())).code,
          "request.invalid",
        );

        for (const search of [
          "before=2",
          "attempt=a",
          "after=2&before=3",
          "after=2&attempt=a",
          "after=2&attempt=a&before=3",
        ]) {
          const invalid = yield* Effect.promise(() =>
            app.handler(new Request(`http://localhost/api/views/runs/${runId}?${search}`)),
          );
          assert.strictEqual(invalid.status, 400, search);
          assert.strictEqual((yield* Effect.promise(() => invalid.json())).code, "request.invalid");
        }
      }),
  );

  it.live("maps typed engine errors onto operator-readable statuses", () =>
    Effect.gen(function* () {
      let moved: BoardMove | undefined;
      const rejecting = Layer.mock(Operator)({
        viewer: testViewer(),
        brief: (id) => Effect.fail(RunNotFoundError.make({ runId: id })),
        runAgain: (id) =>
          id === runId
            ? Effect.fail(
                RunOperationRejectedError.make({
                  runId: id,
                  operation: "runAgain",
                  state: "Running",
                }),
              )
            : Effect.fail(
                LoopNotFoundError.make({
                  loop: loopName,
                  message: `Run ${id} cannot run again: loop "${loopName}" is not loaded.`,
                }),
              ),
        overview: Effect.succeed(overview),
        detail: (id, request) =>
          request?._tag === "EarlierTranscriptRequest"
            ? Effect.fail(
                TranscriptAttemptNotFoundError.make({ runId: id, attemptId: request.attemptId }),
              )
            : Effect.fail(RunNotFoundError.make({ runId: id })),
        githubChanges: () =>
          Effect.fail(
            GitHubItemNotFoundError.make({
              operation: "fetch-item-timeline",
              item: 247,
              message:
                "Issue or pull request basaltbytes/usine#247 was not found on GitHub. It was deleted or transferred, or the GitHub App can no longer read it.",
            }),
          ),
        approve: (id: RunId) =>
          Effect.fail(
            RunOperationRejectedError.make({ runId: id, operation: "approve", state: "Running" }),
          ),
        retry: (id: RunId) =>
          Effect.fail(
            RunRetryBlockedError.make({
              runId: id,
              openRunId: RunId.make("run-open"),
              message: `Cannot retry run ${id}: run run-open of loop "fix-ci" is open on the same item. Cancel run run-open, or try again after it closes.`,
            }),
          ),
        cancel: (id) =>
          Effect.fail(
            RunOperationRejectedError.make({ runId: id, operation: "cancel", state: "Failed" }),
          ),
        moveBoardItem: (move) => {
          if (move.toLane === "Ready")
            return Effect.fail(
              BoardLaneNotFoundError.make({ repository: move.repository, lane: move.toLane }),
            );
          if (move.toLane === "proposed:ready")
            return Effect.fail(
              BoardLaneReadOnlyError.make({ repository: move.repository, lane: move.toLane }),
            );
          return Effect.sync(() => void (moved = move));
        },
        taskSummary: (repository, item) =>
          Effect.fail(BoardItemNotFoundError.make({ repository, item })),
        task: (repository, item) => Effect.fail(BoardItemNotFoundError.make({ repository, item })),
        configuration: Effect.succeed(configurationView),
      });
      const rejectingApp = HttpRouter.toWebHandler(
        operatorRoutes.pipe(HttpRouter.provideRequest(rejecting)),
        { disableLogger: true },
      );
      try {
        const missing = yield* Effect.promise(() =>
          rejectingApp.handler(new Request("http://localhost/api/runs/run-2")),
        );
        const actual10 = yield* Effect.promise(() => missing.json());
        assert.deepStrictEqual(actual10, {
          code: "run.not_found",
          data: { runId: "run-2" },
          message: "Run run-2 was not found.",
        });

        const offBoard = yield* Effect.promise(() =>
          rejectingApp.handler(
            new Request("http://localhost/api/projects/basaltbytes/usine/tasks/9999"),
          ),
        );
        assert.strictEqual(offBoard.status, 404);
        const actual11 = yield* Effect.promise(() => offBoard.json());
        assert.deepStrictEqual(actual11, {
          code: "usine.item_not_found",
          data: { repository: "basaltbytes/usine", item: 9999 },
          message: "Item basaltbytes/usine#9999 isn't on the board.",
        });

        const gone = yield* Effect.promise(() =>
          rejectingApp.handler(new Request(`http://localhost/api/runs/${runId}/github-changes`)),
        );
        assert.strictEqual(gone.status, 404);
        const actual12 = yield* Effect.promise(() => gone.json());
        assert.deepStrictEqual(actual12, {
          code: "code_host.item_not_found",
          data: { item: 247 },
          message:
            "Item #247 was not found on GitHub. It was deleted or transferred, or usine can no longer read it.",
        });

        const rejected = yield* Effect.promise(() =>
          rejectingApp.handler(
            new Request(`http://localhost/api/runs/${runId}/approve`, { method: "POST" }),
          ),
        );
        assert.strictEqual(rejected.status, 409);
        const actual13 = yield* Effect.promise(() => rejected.json());
        assert.deepStrictEqual(actual13, {
          code: "run.operation_rejected",
          data: { runId, operation: "approve", state: "Running" },
          message: `Run ${runId} can't be approved while it is running.`,
        });

        const cancel = yield* Effect.promise(() =>
          rejectingApp.handler(
            new Request(`http://localhost/api/runs/${runId}/cancel`, { method: "POST" }),
          ),
        );
        assert.strictEqual(cancel.status, 409);
        const actual14 = yield* Effect.promise(() => cancel.json());
        assert.deepStrictEqual(actual14, {
          code: "run.operation_rejected",
          data: { runId, operation: "cancel", state: "Failed" },
          message: `Run ${runId} can't be canceled while it is failed.`,
        });

        const blocked = yield* Effect.promise(() =>
          rejectingApp.handler(
            new Request(`http://localhost/api/runs/${runId}/retry`, { method: "POST" }),
          ),
        );
        assert.strictEqual(blocked.status, 409);
        const actual15 = yield* Effect.promise(() => blocked.json());
        assert.deepStrictEqual(actual15, {
          code: "run.retry_blocked",
          data: { runId, openRunId: "run-open" },
          message: `Run ${runId} can't run again while run run-open of its loop is open on the same item. Cancel run run-open, or try again after it closes.`,
        });

        const json2 = jsonKey({
          task: "Look again",
          agent: agentName,
        });
        const edit = json2;
        const open = yield* Effect.promise(() =>
          rejectingApp.handler(
            new Request(`http://localhost/api/runs/${runId}/run-again`, {
              method: "POST",
              body: edit,
            }),
          ),
        );
        assert.strictEqual(open.status, 409);
        const actual16 = yield* Effect.promise(() => open.json());
        assert.deepStrictEqual(actual16, {
          code: "run.operation_rejected",
          data: { runId, operation: "runAgain", state: "Running" },
          message: `Run ${runId} is running. Only a succeeded or canceled run can run again.`,
        });
        const retired = yield* Effect.promise(() =>
          rejectingApp.handler(
            new Request("http://localhost/api/runs/run-3/run-again", {
              method: "POST",
              body: edit,
            }),
          ),
        );
        assert.strictEqual(retired.status, 404);
        const actual17 = yield* Effect.promise(() => retired.json());
        assert.deepStrictEqual(actual17, {
          code: "usine.loop_not_found",
          data: { loop: loopName },
          message: `No loaded loop is named ${loopName}, or the short name is ambiguous. Use project/loop.`,
        });

        const wrongAttempt = AttemptId.make("attempt-from-another-run");
        const earlier = yield* Effect.promise(() =>
          rejectingApp.handler(
            new Request(
              `http://localhost/api/views/runs/${runId}?attempt=${wrongAttempt}&before=2`,
            ),
          ),
        );
        assert.strictEqual(earlier.status, 404);
        const actual18 = yield* Effect.promise(() => earlier.json());
        assert.deepStrictEqual(actual18, {
          code: "run.attempt_not_found",
          data: { runId, attemptId: wrongAttempt },
          message: `Attempt ${wrongAttempt} doesn't belong to run ${runId}.`,
        });

        const move = yield* Effect.promise(() =>
          rejectingApp.handler(
            new Request("http://localhost/api/projects/basaltbytes/usine/items/31/lane", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: jsonKey({ toLane: BoardLaneId.make("authored:Review") }),
            }),
          ),
        );
        assert.strictEqual(move.status, 200);
        assert.strictEqual(moved?.repository, repositoryName);
        assert.strictEqual(moved?.item, 31);
        assert.strictEqual(moved?.toLane, "authored:Review");
        const unknownLane = yield* Effect.promise(() =>
          rejectingApp.handler(
            new Request("http://localhost/api/projects/basaltbytes/usine/items/31/lane", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: jsonKey({ toLane: "Ready" }),
            }),
          ),
        );
        assert.strictEqual(unknownLane.status, 404);
        const actual19 = yield* Effect.promise(() => unknownLane.json());
        assert.deepStrictEqual(actual19, {
          code: "usine.lane_not_found",
          data: { lane: "Ready" },
          message: "Lane Ready was not found on the board.",
        });
        const proposed = yield* Effect.promise(() =>
          rejectingApp.handler(
            new Request("http://localhost/api/projects/basaltbytes/usine/items/31/lane", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: jsonKey({ toLane: "proposed:ready" }),
            }),
          ),
        );
        assert.strictEqual(proposed.status, 409);
        const actual20 = yield* Effect.promise(() => proposed.json());
        assert.deepStrictEqual(actual20, {
          code: "usine.lane_read_only",
          data: { lane: "proposed:ready" },
          message:
            "Lane proposed:ready is read-only. To move items, configure label-backed lanes in usine.yaml.",
        });

        // Authored fields are validated strictly, although JSON is accepted regardless of
        // Content-Type.
        for (const body of ["{", '{"toLane":"authored:Review","typo":true}', '{"toLane":42}']) {
          const invalid = yield* Effect.promise(() =>
            rejectingApp.handler(
              new Request("http://localhost/api/projects/basaltbytes/usine/items/31/lane", {
                method: "POST",
                body,
              }),
            ),
          );
          assert.strictEqual(invalid.status, 400);
          const refusal = yield* Effect.promise(() => invalid.json());
          assert.strictEqual(refusal.code, "request.invalid");
          assert.strictEqual(refusal.data.part, "body");
        }
        const simplePost = yield* Effect.promise(() =>
          rejectingApp.handler(
            new Request("http://localhost/api/projects/basaltbytes/usine/items/31/lane", {
              method: "POST",
              body: '{"toLane":"authored:Done"}',
            }),
          ),
        );
        assert.strictEqual(simplePost.status, 200);
        assert.strictEqual(moved?.toLane, "authored:Done");
      } finally {
        yield* Effect.promise(() => rejectingApp.dispose());
      }
    }),
  );

  it.live(
    "round-trips the derived client through a listening server for reads, interventions, cursors, and typed failures",
    () =>
      Effect.gen(function* () {
        const observed: Array<TranscriptRequest> = [];
        const interventions: Array<string> = [];
        const record = (operation: string) => Effect.sync(() => void interventions.push(operation));
        const edits: Array<EditAndRetry> = [];
        const againEdits: Array<EditAndRetry> = [];
        const opened = Claimed.make({
          eventId: EventId.make("run-again-event"),
          runId: RunId.make("run-2"),
        });
        const inputs: Array<SessionIntervention> = [];
        const live = Layer.mock(Operator)({
          viewer: testViewer(),
          resolveFailure: (id, attemptId) =>
            attemptId === "attempt/1"
              ? record(`resolve:${id}:${attemptId}`)
              : Effect.fail(
                  RunOperationRejectedError.make({
                    runId: id,
                    operation: "resolveFailure",
                    state: "Failed",
                  }),
                ),
          applyCiLabels: (id, attemptId) =>
            attemptId === "attempt/1"
              ? record(`ci-labels:${id}:${attemptId}`)
              : Effect.fail(
                  CiNotPassedError.make({
                    runId: id,
                    head: CommitSha.make("a".repeat(40)),
                    message:
                      "CI on head aaaa is still pending. usine applied no completion labels.",
                  }),
                ),
          agents: Effect.succeed([agentName]),
          editAndRetry: (_id, edit) =>
            Effect.sync(() => {
              edits.push(edit);
            }),
          runAgain: (_id, edit) =>
            Effect.sync(() => {
              againEdits.push(edit);
              return opened;
            }),
          intervene: (_id, input) =>
            Effect.sync(() => {
              inputs.push(input);
            }),
          overview: Effect.succeed(overview),
          detail: (id, request) => {
            if (id !== runId) return Effect.fail(RunNotFoundError.make({ runId: id }));
            if (request?._tag === "EarlierTranscriptRequest" && request.attemptId !== "attempt/1") {
              return Effect.fail(
                TranscriptAttemptNotFoundError.make({ runId: id, attemptId: request.attemptId }),
              );
            }
            return Effect.sync(() => {
              if (request !== undefined) observed.push(request);
              return detail;
            });
          },
          githubChanges: () => Effect.succeed(githubChanges),
          approve: (id) =>
            id === runId
              ? record(`approve:${id}`)
              : Effect.fail(
                  RunOperationRejectedError.make({
                    runId: id,
                    operation: "approve",
                    state: "Running",
                  }),
                ),
          dismissNeed: (key) => record(`dismiss:${key.id}:${key.revision}`),
          undoDismissNeed: (key) => record(`undo:${key.id}:${key.revision}`),
          resetCycleBudget: (id) =>
            id === "current-ask"
              ? record(`reset:${id}`).pipe(
                  Effect.as(
                    CycleBudgetResetView.make({
                      replayedCiFixEventIds: [EventId.make("blocked-ci-fix")],
                    }),
                  ),
                )
              : Effect.fail(CycleBudgetResetRejectedError.make({ askId: id })),
          retry: (id) => record(`retry:${id}`),
          cancel: (id) => record(`cancel:${id}`),
          discardLeftovers: (worker) =>
            Effect.fail(LeftoversDiscardRejectedError.make({ worker, running: 2 })),
          pause: (loop) =>
            loop === loopName
              ? record(`pause:${loop}`).pipe(
                  Effect.as(LoopRuntimeState.make({ loop, paused: true })),
                )
              : Effect.fail(BackendUnavailableError.make({ message: "Setup is required." })),
          unpause: (loop) =>
            record(`unpause:${loop}`).pipe(
              Effect.as(LoopRuntimeState.make({ loop, paused: false })),
            ),
          moveBoardItem: (move) => record(`move:${move.repository}#${move.item}:${move.toLane}`),
          taskSummary: (repository, item) =>
            repository === repositoryName && item === 31
              ? Effect.succeed(taskSummaryView)
              : Effect.fail(BoardItemNotFoundError.make({ repository, item })),
          task: (repository, item) =>
            repository === repositoryName && item === 31
              ? Effect.succeed(task)
              : Effect.fail(BoardItemNotFoundError.make({ repository, item })),
          configuration: Effect.succeed(configurationView),
        });
        const server = HttpRouter.serve(operatorRoutes.pipe(HttpRouter.provideRequest(live))).pipe(
          Layer.provideMerge(NodeHttpServer.layerTest),
        );
        yield* Effect.gen(function* () {
          const { operator: client, views } = yield* HttpApiClient.make(OperatorApi);
          const currentOverview = yield* client.overview();
          assert.deepStrictEqual(currentOverview, overviewSummary(overview));
          const currentAgents = yield* client.agents();
          assert.deepStrictEqual(currentAgents, [agentName]);
          const currentConfiguration = yield* client.configuration();
          assert.deepStrictEqual(currentConfiguration, configurationSummary(configurationView));
          const fullConfiguration = yield* views.configuration();
          assert.deepStrictEqual(fullConfiguration, configurationView);
          const edit = EditAndRetry.make({
            task: AttemptTask.make("Fix the reviewed behavior"),
            agent: agentName,
          });
          yield* client.editAndRetry({ params: { runId }, payload: edit });
          const runAgainResult = yield* client.runAgain({ params: { runId }, payload: edit });
          assert.deepStrictEqual(runAgainResult, opened);
          assert.deepStrictEqual(againEdits, [edit]);
          const input = SessionIntervention.make({
            attemptId: AttemptId.make("attempt/1"),
            target: ParentTarget.make(),
            action: OperatorMessage.make({ message: "Continue carefully" }),
          });
          yield* client.intervene({ params: { runId }, payload: input });
          assert.deepStrictEqual(edits, [edit]);
          assert.deepStrictEqual(inputs, [input]);
          const requests = [
            ColdTranscriptRequest.make(),
            TailTranscriptRequest.make({ after: TranscriptSequence.make(7) }),
            EarlierTranscriptRequest.make({
              attemptId: AttemptId.make("attempt/1"),
              before: TranscriptSequence.make(4),
            }),
          ];
          for (const query of requests) {
            const runDetail = yield* views.run({ params: { runId }, query });
            assert.deepStrictEqual(runDetail, detail);
          }
          assert.deepStrictEqual(observed, requests);
          const currentGithubChanges = yield* client.githubChanges({ params: { runId } });
          assert.deepStrictEqual(currentGithubChanges, githubChanges);
          const currentTask = yield* client.task({
            params: { owner: "basaltbytes", repository: "usine", item: GitHubItemNumber.make(31) },
          });
          assert.deepStrictEqual(currentTask, taskSummary(taskSummaryView));
          const currentProject = yield* client.project({
            params: { project: ProjectId.make("workspace") },
          });
          const [workspace] = overview.projects;
          assert(workspace !== undefined);
          assert.deepStrictEqual(currentProject, projectSummary(workspace));
          const nextTask = yield* client.projectTask({
            params: { project: ProjectId.make("workspace"), item: GitHubItemNumber.make(31) },
            query: { repository: repositoryName },
          });
          assert.deepStrictEqual(nextTask, taskSummary(taskSummaryView));
          const unrelatedProject = yield* client
            .projectTask({
              params: { project: ProjectId.make("workspace"), item: GitHubItemNumber.make(31) },
              query: { repository: RepositoryName.make("other/repository") },
            })
            .pipe(Effect.flip);
          assert.isTrue(
            isApiError(unrelatedProject, "usine.repository_not_in_project"),
            unrelatedProject.message,
          );
          for (const action of ["dismissNeed", "undoDismissNeed"] as const) {
            const actionResult = yield* client[action]({
              payload: AttentionKey.make({
                id: "finding",
                revision: AttentionRevision.make("revision"),
              }),
            });
            assert.deepStrictEqual(actionResult, { ok: true });
          }
          const resetResult = yield* client.resetCycleBudget({
            payload: { askId: CycleBudgetAskId.make("current-ask") },
          });
          assert.deepStrictEqual(resetResult.replayedCiFixEventIds, [
            EventId.make("blocked-ci-fix"),
          ]);
          const resolution = yield* client.resolveFailure({
            params: { runId },
            payload: { attemptId: AttemptId.make("attempt/1") },
          });
          assert.deepStrictEqual(resolution, { ok: true });
          const staleResolution = yield* Effect.flip(
            client.resolveFailure({
              params: { runId },
              payload: { attemptId: AttemptId.make("older-attempt") },
            }),
          );
          assert.isTrue(
            isApiError(staleResolution, "run.operation_rejected"),
            staleResolution.message,
          );
          const labelled = yield* client.applyCiLabels({
            params: { runId },
            payload: { attemptId: AttemptId.make("attempt/1") },
          });
          assert.deepStrictEqual(labelled, { ok: true });
          const unpassed = yield* Effect.flip(
            client.applyCiLabels({
              params: { runId },
              payload: { attemptId: AttemptId.make("older-attempt") },
            }),
          );
          assert.isTrue(isApiError(unpassed, "run.ci_not_passed"), unpassed.message);
          assert.include(unpassed.message, "still pending");
          for (const action of ["approve", "retry", "cancel"] as const) {
            const currentActionResult = yield* client[action]({ params: { runId } });
            assert.deepStrictEqual(currentActionResult, { ok: true });
          }
          for (const action of ["pause", "unpause"] as const) {
            const nextActionResult = yield* client[action]({ params: { loop: loopName } });
            assert.deepStrictEqual(nextActionResult, {
              ok: true,
            });
          }
          const moveResult = yield* client.moveBoardItem({
            params: { owner: "basaltbytes", repository: "usine", item: GitHubItemNumber.make(31) },
            payload: { toLane: BoardLaneId.make("authored:Review") },
          });
          assert.deepStrictEqual(moveResult, { ok: true });
          const kept = yield* Effect.flip(
            client.discardLeftovers({ params: { worker: WorkerName.make("local") } }),
          );
          assert.isTrue(isApiError(kept, "usine.leftovers_discard_rejected"), kept.message);
          assert.strictEqual(
            kept.message,
            "2 attempts are still running on worker local. Discard its leftovers after they end.",
          );
          assert.deepStrictEqual(interventions, [
            "dismiss:finding:revision",
            "undo:finding:revision",
            "reset:current-ask",
            `resolve:${runId}:attempt/1`,
            `ci-labels:${runId}:attempt/1`,
            `approve:${runId}`,
            `retry:${runId}`,
            `cancel:${runId}`,
            `pause:${loopName}`,
            `unpause:${loopName}`,
            "move:basaltbytes/usine#31:authored:Review",
          ]);

          const missingId = RunId.make("missing/run");
          const staleReset = yield* Effect.flip(
            client.resetCycleBudget({ payload: { askId: CycleBudgetAskId.make("stale-ask") } }),
          );
          assert.isTrue(
            isApiError(staleReset, "run.cycle_budget_reset_rejected"),
            staleReset.message,
          );
          const missing = yield* Effect.flip(
            views.run({ params: { runId: missingId }, query: ColdTranscriptRequest.make() }),
          );
          assert.isTrue(isApiError(missing, "run.not_found"), missing.message);
          assert.strictEqual(missing.message, `Run ${missingId} was not found.`);
          const wrongAttempt = yield* Effect.flip(
            views.run({
              params: { runId },
              query: EarlierTranscriptRequest.make({
                attemptId: AttemptId.make("other-attempt"),
                before: TranscriptSequence.make(4),
              }),
            }),
          );
          assert.isTrue(isApiError(wrongAttempt, "run.attempt_not_found"), wrongAttempt.message);

          const rejected = yield* Effect.flip(client.approve({ params: { runId: missingId } }));
          assert.isTrue(isApiError(rejected, "run.operation_rejected"), rejected.message);
          const unavailable = yield* Effect.flip(
            client.pause({ params: { loop: LoopName.make("setup-required") } }),
          );
          assert.isTrue(isApiError(unavailable, "usine.unavailable"), unavailable.message);
          assert.strictEqual(
            unavailable.message,
            "GitHub isn't connected. Finish setup to use operator actions.",
          );
        }).pipe(Effect.provide(server));
      }),
  );

  it.live("serves client routes without masking missing API routes or static files", () =>
    Effect.gen(function* () {
      const webRoot = yield* Effect.flatMap(FileSystem.FileSystem, (fileSystem) =>
        fileSystem.makeTempDirectory({
          directory: dirname(join(tmpdir(), "usine-web-")),
          prefix: basename(join(tmpdir(), "usine-web-")),
        }),
      );
      const assets = join(webRoot, "assets");
      yield* Effect.flatMap(FileSystem.FileSystem, (fileSystem) =>
        fileSystem.makeDirectory(assets),
      );
      yield* Effect.all(
        [
          Effect.flatMap(FileSystem.FileSystem, (fileSystem) =>
            fileSystem.writeFileString(join(webRoot, "index.html"), "<main>usine operator</main>"),
          ),
          Effect.flatMap(FileSystem.FileSystem, (fileSystem) =>
            fileSystem.writeFileString(join(assets, "app.css"), ":root { color-scheme: dark; }"),
          ),
          Effect.flatMap(FileSystem.FileSystem, (fileSystem) =>
            fileSystem.writeFile(
              join(assets, "app.css.br"),
              brotliCompressSync(":root { color-scheme: dark; }"),
            ),
          ),
        ],
        { concurrency: "unbounded" },
      );
      const web = HttpRouter.toWebHandler(
        Layer.mergeAll(
          operatorRoutes,
          staticRoutes(webRoot, "https://usine.example").pipe(Layer.provide(NodePath.layer)),
        ).pipe(HttpRouter.provideRequest(Layer.mergeAll(backend, NodeHttpPlatform.layer))),
        { disableLogger: true },
      );
      try {
        const api = yield* Effect.promise(() =>
          web.handler(new Request("http://localhost/api/overview")),
        );
        assert.strictEqual(api.status, 200);

        const shell = yield* Effect.promise(() => web.handler(new Request("http://localhost/")));
        assert.strictEqual(shell.status, 200);
        const actual21 = yield* Effect.promise(() => shell.text());
        assert.strictEqual(actual21, "<main>usine operator</main>");

        const configuration = yield* Effect.promise(() =>
          web.handler(new Request("http://localhost/configuration/loops")),
        );
        assert.strictEqual(configuration.status, 200);
        assert.deepStrictEqual(
          Object.fromEntries(configuration.headers),
          Object.fromEntries(shell.headers),
        );
        const actual22 = yield* Effect.promise(() => configuration.text());
        assert.strictEqual(actual22, "<main>usine operator</main>");

        const project = yield* Effect.promise(() =>
          web.handler(new Request("http://localhost/projects/basaltbytes/usine?run=run-1")),
        );
        assert.strictEqual(project.status, 200);
        const actual23 = yield* Effect.promise(() => project.text());
        assert.strictEqual(actual23, "<main>usine operator</main>");

        const missingApi = yield* Effect.promise(() =>
          web.handler(new Request("http://localhost/api/does-not-exist")),
        );
        assert.strictEqual(missingApi.status, 404);

        const asset = yield* Effect.promise(() =>
          web.handler(new Request("http://localhost/assets/app.css")),
        );
        assert.strictEqual(asset.status, 200);
        const actual24 = yield* Effect.promise(() => asset.text());
        assert.strictEqual(actual24, ":root { color-scheme: dark; }");

        const encodedAsset = yield* Effect.promise(() =>
          web.handler(
            new Request("http://localhost/assets/app.css", {
              headers: { "accept-encoding": "gzip, br" },
            }),
          ),
        );
        assert.strictEqual(encodedAsset.headers.get("content-encoding"), "br");
        assert.strictEqual(encodedAsset.headers.get("content-type"), "text/css");
        assert.strictEqual(encodedAsset.headers.get("vary"), "Accept-Encoding");
        const encodedBytes = yield* Effect.promise(() => encodedAsset.arrayBuffer());
        assert.strictEqual(
          brotliDecompressSync(new Uint8Array(encodedBytes)).toString(),
          ":root { color-scheme: dark; }",
        );
        const gzipOnly = yield* Effect.promise(() =>
          web.handler(
            new Request("http://localhost/assets/app.css", {
              headers: { "accept-encoding": "gzip" },
            }),
          ),
        );
        assert.strictEqual(gzipOnly.headers.get("content-encoding"), null);
        const actualGzipOnly = yield* Effect.promise(() => gzipOnly.text());
        assert.strictEqual(actualGzipOnly, ":root { color-scheme: dark; }");

        const missing = yield* Effect.promise(() =>
          web.handler(new Request("http://localhost/assets/missing.js")),
        );
        assert.strictEqual(missing.status, 404);

        // Encoded traversal must never escape the assets root.
        const traversal = yield* Effect.promise(() =>
          web.handler(new Request("http://localhost/assets/%2e%2e/index.html")),
        );
        assert.strictEqual(traversal.status, 404);

        const missingFile = yield* Effect.promise(() =>
          web.handler(new Request("http://localhost/favicon.ico")),
        );
        assert.strictEqual(missingFile.status, 404);
      } finally {
        yield* Effect.promise(() => web.dispose());
        yield* Effect.flatMap(FileSystem.FileSystem, (fileSystem) =>
          fileSystem.remove(webRoot, { recursive: true }),
        );
      }
    }).pipe(Effect.provide(NodeFileSystem.layer)),
  );
  // Linux routes all of 127.0.0.0/8 to the loopback interface; macOS has only 127.0.0.1.
  it.live.skipIf(process.platform !== "linux")(
    "listens on 127.0.0.1 only and applies security headers to the assembled server",
    () =>
      Effect.gen(function* () {
        const port = yield* Effect.callback<Port>((resume) => {
          const resolve = (value: Port) => resume(Effect.succeed(value));
          const probe = createServer();
          probe.listen({ host: SERVER_HOST, port: 0 }, () => {
            // Node event callbacks decode their arguments synchronously.
            // @effect-diagnostics-next-line schemaSync:off
            const { port: free } = Schema.decodeUnknownSync(Schema.Struct({ port: Port }))(
              probe.address(),
            );
            probe.close(() => resolve(free));
          });
        });
        const webRoot = yield* Effect.flatMap(FileSystem.FileSystem, (fileSystem) =>
          fileSystem.makeTempDirectory({
            directory: dirname(join(tmpdir(), "usine-web-")),
            prefix: basename(join(tmpdir(), "usine-web-")),
          }),
        );
        const overview = (host: string) =>
          webRequest(`http://${host}:${port}/api/overview`).pipe(
            Effect.mapBoth({
              onFailure: (cause) => RequestFailed.make({ cause }),
              onSuccess: (response) => {
                assert.equal(response.headers.get("x-frame-options"), "DENY");
                assert.equal(response.headers.get("strict-transport-security"), "max-age=31536000");
                return response.status;
              },
            }),
            Effect.orElseSucceed(() => "unreachable"),
          );
        try {
          const statuses = yield* Effect.gen(function* () {
            const fixtureBackend = backend;
            const authentication = yield* authFixture();

            const listener = yield* listenForStartup(port, "test");
            yield* Layer.build(
              serverLayer(fixtureBackend, webRoot, listener, authentication).pipe(
                Layer.provide(apiCatalogs),
              ),
            );
            yield* listener.started;
            return yield* Effect.all([overview("127.0.0.1"), overview("127.0.0.2")]);
          }).pipe(Effect.scoped);
          assert.deepStrictEqual(statuses, [401, "unreachable"]);
        } finally {
          yield* Effect.flatMap(FileSystem.FileSystem, (fileSystem) =>
            fileSystem.remove(webRoot, { recursive: true }),
          );
        }
      }).pipe(Effect.provide(Layer.provideMerge(NodeServices.layer, FetchHttpClient.layer))),
  );
});

const credentialFields = [
  "scopes",
  "permissions",
  "operations",
  "pluginOperations",
  "expiresAt",
] as const;

const payloadKeys = (ast: SchemaAST.AST): Array<PropertyKey> =>
  SchemaAST.isUnion(ast)
    ? ast.types.flatMap(payloadKeys)
    : SchemaAST.isObjects(ast)
      ? ast.propertySignatures.map(({ name }) => name)
      : [];

it.live("keeps credential writes within the caller's grants, operation ceiling and expiry", () =>
  Effect.gen(function* () {
    const endpoints = [AuthApi, ...Object.values(OperatorApi.groups)].flatMap((group) =>
      Object.values(group.endpoints).flatMap((endpoint: HttpApiEndpoint.Top) => {
        const keys = new Set(
          [...endpoint.payload.values()].flatMap(({ schemas }) =>
            schemas.flatMap((schema) => payloadKeys(SchemaAST.toEncoded(schema.ast))),
          ),
        );
        const fields = credentialFields.filter((field) => keys.has(field));
        return fields.length === 0
          ? []
          : [
              {
                endpoint,
                keys,
                fields,
                operation: OperationId.make(`${group.identifier}.${endpoint.identifier}`),
              },
            ];
      }),
    );
    assert.isAtLeast(endpoints.length, 3);

    const recheck = OperationName.make("tool.recheck");
    const declared = Layer.mock(PluginOperations)({
      loaded: [
        {
          plugin: PluginName.make("tool"),
          label: "Check again",
          descriptor: {
            name: recheck,
            label: MessageCode.make("tool.recheck_label"),
            parameters: Schema.Struct({}),
            permission: "read",
            scope: "repository",
            confirm: false,
          },
        },
      ],
    });
    const alpha = ProjectScope.make({ project: ProjectId.make("alpha") });
    const reader = [PermissionGrant.make({ permission: "read", scope: alpha })];
    const maintainer = RoleBinding.make({
      name: "alice-alpha",
      member: alice.id,
      role: "maintainer",
      scope: alpha,
    }).permissions;
    const expiresAt = (yield* Clock.currentTimeMillis) + 3_600_000;
    const operations = endpoints.map(({ operation }) => operation);
    const outside = OperationId.make("operator.overview");
    const mixedGrants = [...reader, ...administratorPermissions];
    const wider = {
      scopes: mixedGrants,
      permissions: mixedGrants,
      operations: [outside],
      pluginOperations: [recheck],
      expiresAt: expiresAt + 1,
    };
    for (const { caller, grants } of [
      { caller: "read-only device", grants: reader },
      { caller: "admin device", grants: administratorPermissions },
      { caller: "maintainer session", grants: maintainer },
    ]) {
      const session = caller === "maintainer session";
      const services = yield* authFixture([alice], alice, () =>
        session ? grants : administratorPermissions,
      );
      const auth = authenticatedRoutes(services);
      const guarded = HttpRouter.toWebHandler(
        Layer.merge(auth.routes, operatorRoutes.pipe(Layer.provide(auth.guard.layer))).pipe(
          HttpRouter.provideRequest(Layer.merge(backend, declared)),
        ),
        { disableLogger: true },
      );
      yield* Effect.addFinalizer(() => Effect.promise(() => guarded.dispose()));
      const currentLink = yield* services.authentication.link;
      const link = new URL(currentLink);
      const browser = yield* services.authentication.consumeLink(
        new URLSearchParams(link.hash.slice(1)).get("link") ?? "",
        Option.none(),
      );
      const issue = (name: string, scopes: ReadonlyArray<PermissionGrant>, ceiling = operations) =>
        services.authentication
          .createToken(Redacted.value(browser.secret), {
            name: TokenName.make(name),
            scopes,
            operations: Option.some(ceiling),
            expiresAt: Option.some(expiresAt),
          })
          .pipe(Effect.map(({ secret }) => Redacted.value(secret)));
      const sibling = yield* issue("Sibling", reader);
      const headers: Record<string, string> = session
        ? {
            cookie: `usine_session=${Redacted.value(browser.secret)}`,
            "x-usine-csrf": browser.csrf,
          }
        : { authorization: `Bearer ${yield* issue("Caller", grants)}` };
      for (const { endpoint, operation, keys, fields } of endpoints) {
        const within = {
          name: "Child",
          scopes: reader,
          permissions: reader,
          operations,
          pluginOperations: [],
          expiresAt,
          challenge: verifierChallenge("v".repeat(43)),
          returnTo: "http://127.0.0.1:8123/return",
        };
        const payload = Object.fromEntries(Object.entries(within).filter(([key]) => keys.has(key)));
        // Exceed one limit at a time so a refusal can't hide a missing check on another field.
        const probes = [
          { limit: "within limits", body: payload, target: sibling },
          ...fields
            .filter((field) => !session || field === "scopes" || field === "permissions")
            .map((field) => ({
              limit: field,
              body: { ...payload, [field]: wider[field] },
              target: sibling,
            })),
        ];
        // Omitting operations keeps the sibling's ceiling. A grant must still fit the caller.
        if (!session && endpoint.identifier === "setScopes")
          probes.push({
            limit: "kept operations",
            body: { scopes: administratorPermissions },
            target: yield* issue("Wider sibling", reader, [outside]),
          });
        for (const { limit, body, target } of probes) {
          const label = `${operation} (${caller}, ${limit})`;
          const current = yield* services.authentication.authenticate(target);
          assert(Option.isSome(current.token));
          const path = endpoint.path.replace(/:id\b/gu, current.token.value.id);
          const response = yield* Effect.promise(() =>
            guarded.handler(
              new Request(`https://usine.example${path}`, {
                method: endpoint.method,
                headers: { ...headers, "content-type": "application/json" },
                body: jsonKey(body),
              }),
            ),
          );
          if (response.status === 403) {
            if (limit === "within limits" && caller !== "read-only device")
              assert.fail(`${label} refused an allowed request`);
            continue;
          }
          assert.equal(response.status, 200, label);
          const result = yield* Effect.promise(() => response.json());
          // Starting sign-in only returns a challenge. Issuing the credential requires separate consent.
          if (endpoint.identifier === "appRequest" || endpoint.identifier === "device") {
            const challenge =
              endpoint.identifier === "appRequest"
                ? Schema.Struct({ request: Schema.String })
                : Schema.Struct({
                    id: Schema.String,
                    userCode: Schema.String,
                    verificationUri: Schema.String,
                    interval: Schema.Finite,
                  });
            yield* Schema.decodeUnknownEffect(challenge, { onExcessProperty: "error" })(result);
            continue;
          }
          const secret =
            endpoint.identifier === "setScopes"
              ? target
              : (yield* Schema.decodeUnknownEffect(Schema.Struct({ token: Schema.String }))(result))
                  .token;
          const access = yield* services.authentication.authenticate(secret);
          assert(Option.isSome(access.token), label);
          const token = access.token.value;
          assert(
            token.scopes.every(({ permission, scope }) => permits(grants, permission, scope)),
            label,
          );
          if (session) continue;
          assert(
            Option.exists(token.operations, (ids) => ids.every((id) => operations.includes(id))),
            label,
          );
          assert.isEmpty(token.pluginOperations, label);
          assert.isAtMost(token.expiresAt, expiresAt, label);
        }
      }
    }
  }).pipe(Effect.scoped),
);

it.live("checks the declared permission for every operator route and each role", () =>
  Effect.gen(function* () {
    const roles = ["viewer", "operator", "maintainer", "admin"] as const;
    for (const role of roles) {
      const binding = RoleBinding.make({
        name: role,
        member: GitHubUserId.make(1),
        role,
        scope:
          role === "admin"
            ? InstanceScope.make()
            : ProjectScope.make({ project: ProjectId.make("alpha") }),
      });
      const secured = HttpRouter.toWebHandler(
        operatorRoutes.pipe(
          HttpRouter.provideRequest(
            Layer.merge(backend, Layer.succeed(RequestPermissions, binding.permissions)),
          ),
        ),
        { disableLogger: true },
      );
      try {
        for (const endpoint of Object.values(OperatorApi.groups.operator.endpoints)) {
          const permission = operatorPermissions[endpoint.identifier];
          const allowed =
            permission === "public" ||
            role === "admin" ||
            binding.permissions.some((grant) => grant.permission === permission);
          const path = endpoint.path
            .replace(/:project\b/g, "alpha")
            .replace(/:[A-Za-z]+/g, "sample");
          const request: RequestInit = { method: endpoint.method };
          if (endpoint.method !== "GET") {
            request.body = "{}";
            request.headers = { "content-type": "application/json" };
          }
          const response = yield* Effect.promise(() =>
            secured.handler(new Request(`http://localhost${path}`, request)),
          );
          assert.equal(
            response.status === 403,
            !allowed,
            `${role}: ${endpoint.method} ${endpoint.path} returned ${response.status}`,
          );
        }
      } finally {
        yield* Effect.promise(() => secured.dispose());
      }
    }
  }),
);

it.live("refuses a merge to a member who can only operate the pull request's project", () =>
  Effect.gen(function* () {
    const statuses: Array<number> = [];
    for (const role of ["operator", "maintainer"] as const) {
      const binding = RoleBinding.make({
        name: role,
        member: GitHubUserId.make(1),
        role,
        scope: ProjectScope.make({ project: ProjectId.make("alpha") }),
      });
      const secured = HttpRouter.toWebHandler(
        operatorRoutes.pipe(
          HttpRouter.provideRequest(
            Layer.merge(backend, Layer.succeed(RequestPermissions, binding.permissions)),
          ),
        ),
        { disableLogger: true },
      );
      try {
        const response = yield* Effect.promise(() =>
          secured.handler(
            new Request(`http://localhost/api/projects/${repositoryName}/pulls/42/merge`, {
              method: "POST",
              body: jsonKey({ head: "c".repeat(40) }),
              headers: { "content-type": "application/json" },
            }),
          ),
        );
        statuses.push(response.status);
        if (role === "operator") {
          const body = yield* Effect.promise(() => response.text());
          assert.include(body, '"code":"access.denied"');
        } else yield* Effect.promise(() => response.body?.cancel() ?? Promise.resolve());
      } finally {
        yield* Effect.promise(() => secured.dispose());
      }
    }
    assert.strictEqual(statuses[0], 403);
    assert.notStrictEqual(statuses[1], 403);
  }),
);

it.live("refuses a supervisor turn every operator route that needs more than read", () =>
  Effect.gen(function* () {
    // An instance admin's grants pass the route's permission check, so only the turn rule refuses.
    const secured = HttpRouter.toWebHandler(
      operatorRoutes.pipe(
        HttpRouter.provideRequest(
          Layer.mergeAll(
            backend,
            Layer.succeed(RequestPermissions, administratorPermissions),
            Layer.succeed(RequestCredentialKind, Option.some("turn" as const)),
          ),
        ),
      ),
      { disableLogger: true },
    );
    try {
      const endpoints = Object.values(OperatorApi.groups.operator.endpoints);
      const refused: Array<string> = [];
      for (const endpoint of endpoints) {
        const path = endpoint.path.replace(/:project\b/g, "alpha").replace(/:[A-Za-z]+/g, "sample");
        const request: RequestInit = { method: endpoint.method };
        if (endpoint.method !== "GET") {
          request.body = "{}";
          request.headers = { "content-type": "application/json" };
        }
        const response = yield* Effect.promise(() =>
          secured.handler(new Request(`http://localhost${path}`, request)),
        );
        // A read can stream, so only a refusal's body is read.
        if (response.status !== 403) {
          yield* Effect.promise(() => response.body?.cancel() ?? Promise.resolve());
          continue;
        }
        const body = yield* Effect.promise(() => response.json());
        if (
          body.code === "access.denied" &&
          body.data.reason === "supervisor_turn" &&
          body.data.operation === `operator.${endpoint.identifier}`
        )
          refused.push(endpoint.identifier);
      }
      const writes = endpoints
        .map(({ identifier }) => identifier)
        .filter((identifier) =>
          ["operate", "maintain", "admin"].includes(operatorPermissions[identifier]),
        );
      assert.deepStrictEqual(refused, writes);
      assert.includeMembers(refused, ["approve", "checkLoop", "cancelUpgrade"]);
    } finally {
      yield* Effect.promise(() => secured.dispose());
    }
  }),
);

it.live("compresses authorized reads and returns an empty 304 for unchanged ones", () =>
  Effect.gen(function* () {
    const request = (headers: Record<string, string> = {}) =>
      app.handler(new Request("http://localhost/api/views/overview", { headers }));
    const plain = yield* Effect.promise(() => request());
    const first = yield* Effect.promise(() => request({ "accept-encoding": "gzip, br" }));
    assert.strictEqual(first.status, 200);
    assert.strictEqual(first.headers.get("content-encoding"), "br");
    assert.include(first.headers.get("vary") ?? "", "Accept-Encoding");
    const etag = first.headers.get("etag");
    assert(etag !== null);
    assert.strictEqual(etag, plain.headers.get("etag"));
    assert.strictEqual(first.headers.get("cache-control"), "private, no-cache");
    const compressed = yield* Effect.promise(() =>
      first.arrayBuffer().then((buffer) => new Uint8Array(buffer)),
    );
    const text = yield* Effect.promise(() => plain.text());
    assert.isBelow(compressed.length, text.length);
    assert.strictEqual(new TextDecoder().decode(brotliDecompressSync(compressed)), text);
    const second = yield* Effect.promise(() =>
      request({ "accept-encoding": "gzip, br", "if-none-match": etag }),
    );
    assert.strictEqual(second.status, 304);
    assert.strictEqual(second.headers.get("content-encoding"), null);
    assert.strictEqual(second.headers.get("etag"), etag);
    const actual26 = yield* Effect.promise(() => second.text());
    assert.strictEqual(actual26, "");
    const navigation = yield* Effect.promise(() =>
      app.handler(
        new Request("http://localhost/api/views/navigation", {
          headers: { "if-none-match": etag },
        }),
      ),
    );
    assert.strictEqual(navigation.status, 200);
    assert.notStrictEqual(navigation.headers.get("etag"), etag);
  }),
);

it.live("keeps the web pages setting in every overview view for a member without admin", () =>
  Effect.gen(function* () {
    const viewer = RoleBinding.make({
      name: "viewer",
      member: GitHubUserId.make(1),
      role: "viewer",
      scope: ProjectScope.make({ project: ProjectId.make("alpha") }),
    });
    const secured = HttpRouter.toWebHandler(
      operatorRoutes.pipe(
        HttpRouter.provideRequest(
          Layer.merge(backend, Layer.succeed(RequestPermissions, viewer.permissions)),
        ),
      ),
      { disableLogger: true },
    );
    yield* Effect.addFinalizer(() => Effect.promise(() => secured.dispose()));
    const read = (path: string, schema: Schema.Decoder<{ readonly webPages: string }>) =>
      Effect.promise(() =>
        secured.handler(new Request(`http://localhost${path}`)).then((response) => response.json()),
      ).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(schema)),
        Effect.map(({ webPages }) => webPages),
      );
    const pages = [
      yield* read("/api/overview", OverviewSummaryView),
      yield* read("/api/views/navigation", NavigationView),
      yield* read("/api/views/overview", FactoryOverview),
    ];
    assert.deepStrictEqual(pages, ["essential", "essential", "essential"]);
  }),
);

it.live(
  "reports the setup-mode reason as the supervisor status of a server without conversations",
  () =>
    Effect.gen(function* () {
      const response = yield* Effect.promise(() =>
        app.handler(new Request("http://localhost/api/conversations/status")),
      );
      assert.strictEqual(response.status, 200);
      const body: unknown = yield* Effect.promise(() => response.json());
      assert.deepStrictEqual(body, {
        state: "setup-required",
        reason: "Conversations are unavailable until GitHub App setup is complete.",
        placement: null,
        tools: null,
        refusal: null,
      });
    }),
);

it.live("retains all linked card membership when the board read omits settled cards", () =>
  Effect.gen(function* () {
    const item = task.items[0];
    const original = overview.projects[0];
    assert(item !== undefined && original !== undefined);
    const member = BoardItemLink.make(item);
    const current = BoardItemLink.make({
      ...member,
      itemKey: ItemKey.make("github:basaltbytes/usine:42"),
      kind: "pr",
      number: GitHubItemNumber.make(42),
      state: "pr-merged",
    });
    const card = BoardTaskView.make({
      ...current,
      repository: repositoryName,
      items: [member, current],
      ...boardRunSummary(
        [
          RunSummaryView.make({
            ...run,
            attempts: run.attempts.map((attempt) => AttemptSummaryView.make(attempt)),
          }),
        ],
        RunSummaryView.make({
          ...run,
          attempts: run.attempts.map((attempt) => AttemptSummaryView.make(attempt)),
        }),
        [member, current],
      ),
      run: RunSummaryView.make({
        ...run,
        attempts: run.attempts.map((attempt) => AttemptSummaryView.make(attempt)),
      }),
      pullRequest: null,
      needsYou: false,
      loops: [],
      usage: TaskUsageView.make({
        durationMillis: 0,
        runningSince: [],
        unmeasured: 0,
        tokens: TokenCount.make(0),
        pools: [],
        cost: null,
      }),
    });
    const project = ProjectView.make({
      ...original,
      board: BoardView.make({
        failures: [],
        lanes: [
          ReadOnlyBoardLaneView.make({
            id: BoardLaneId.make("Done"),
            name: LaneName.make("Done"),
            origin: "authored",
            sources: [StateLaneSource.make({ state: "pr-merged" })],
            items: [card],
            totalItems: 1,
          }),
        ],
      }),
    });
    const read = Layer.effect(
      Operator,
      Effect.map(Operator, (service) => ({
        ...service,
        overview: Effect.succeed(ReadyOverview.make({ ...overview, projects: [project] })),
      })),
    ).pipe(Layer.provide(backend));
    const boardApp = HttpRouter.toWebHandler(operatorRoutes.pipe(HttpRouter.provideRequest(read)), {
      disableLogger: true,
    });
    try {
      const response = yield* Effect.promise(() =>
        boardApp.handler(new Request("http://localhost/api/views/projects/workspace/board")),
      );
      assert.strictEqual(response.status, 200);
      const actual27 = yield* Effect.promise(() => response.json());
      const paged = yield* Schema.decodeUnknownEffect(ProjectBoardView)(actual27);
      assert.deepStrictEqual(paged.board.cardedItemKeys, [member.itemKey, current.itemKey]);
      assert.deepStrictEqual(paged.board.lanes[0]?.items, []);
      assert.strictEqual(paged.board.lanes[0]?.totalItems, 1);
      assert.deepStrictEqual(
        paged.runs?.map(({ id }) => id),
        project.runs?.map(({ id }) => id),
      );
    } finally {
      yield* Effect.promise(() => boardApp.dispose());
    }
  }),
);

it.live("streams small changes and replays missed revisions without payloads", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const context = yield* Layer.build(changeBusLayer);
      const bus = Context.get(context, ChangeBus);
      {
        const streamApp = HttpRouter.toWebHandler(
          Layer.merge(
            operatorRoutes.pipe(Layer.provide(Layer.succeed(ChangeBus, bus))),
            responseCompression,
          ).pipe(HttpRouter.provideRequest(backend)),
          {
            disableLogger: true,
          },
        );
        const open = (last?: string) => {
          const headers = new Headers({ "accept-encoding": "br, gzip" });
          if (last !== undefined) headers.set("last-event-id", last);
          return streamApp.handler(new Request("http://localhost/api/changes", { headers }));
        };
        try {
          const response = yield* Effect.promise(() => open());
          assert.strictEqual(response.headers.get("content-type"), "text/event-stream");
          assert.strictEqual(response.headers.get("content-encoding"), null);
          const reader = response.body?.getReader();
          assert(reader !== undefined);
          const first = new TextDecoder().decode(
            (yield* Effect.promise(() => reader.read())).value,
          );
          assert.include(first, ": heartbeat");
          const cursor = /id: (\d+)/u.exec(first)?.[1];
          assert(cursor !== undefined);
          yield* bus.publish([
            { audience: InstanceScope.make(), target: { kind: "project", id: "workspace" } },
          ]);
          const changed = new TextDecoder().decode(
            (yield* Effect.promise(() => reader.read())).value,
          );
          assert.include(changed, '"kind":"project","id":"workspace"');
          assert.notInclude(changed, "Renamed workspace");
          assert.isBelow(changed.length, 1_024);
          yield* Effect.promise(() => reader.cancel());
          const resumed = yield* Effect.promise(() => open(cursor));
          const replayReader = resumed.body?.getReader();
          assert(replayReader !== undefined);
          const replay = new TextDecoder().decode(
            (yield* Effect.promise(() => replayReader.read())).value,
          );
          assert.include(replay, '"reset":false');
          assert.include(replay, '"kind":"project","id":"workspace"');
          yield* Effect.promise(() => replayReader.cancel());
          for (const invalidCursor of ["not-a-revision", "0", String(Number.MAX_SAFE_INTEGER)]) {
            const reset = yield* Effect.promise(() => open(invalidCursor));
            const resetReader = reset.body?.getReader();
            assert(resetReader !== undefined);
            const frame = new TextDecoder().decode(
              (yield* Effect.promise(() => resetReader.read())).value,
            );
            assert.include(frame, '"reset":true');
            yield* Effect.promise(() => resetReader.cancel());
          }
        } finally {
          yield* Effect.promise(() => streamApp.dispose());
        }
      }
    }),
  ),
);

class RequestFailed extends Schema.TaggedError<RequestFailed, { readonly Brand: unique symbol }>()(
  "RequestFailed",
  { cause: Schema.Defect() },
) {}

describe("what the operator HTTP API answers for the caller", () => {
  const readOnWorkspace = [
    PermissionGrant.make({
      permission: "read",
      scope: ProjectScope.make({ project: ProjectId.make("workspace") }),
    }),
  ];
  const pullRequestNumber = GitHubItemNumber.make(42);
  const readHead = CommitSha.make("a".repeat(40));
  const movedHead = CommitSha.make("c".repeat(40));
  const loopKey = ConfigurationEntityKey.make({
    kind: "loop",
    identifier: ConfigurationEntityId.make("workspace/review-issue"),
  });
  const summary = RunSummaryView.make({
    ...run,
    attempts: run.attempts.map((attempt) => AttemptSummaryView.make(attempt)),
  });
  const pullRequestLink = BoardItemLink.make({
    itemKey: ItemKey.make("github:basaltbytes/usine:42"),
    kind: "pr",
    number: pullRequestNumber,
    title: "Review issue 31",
    url: "https://github.com/basaltbytes/usine/pull/42",
    state: "pr-open",
    labels: [],
    conflicting: false,
  });
  const workspace = ProjectId.make("workspace");
  const workspaceLoop = LoopName.make("workspace/review-issue");
  /** The fixture's instance with its repository in the `workspace` project. */
  const workspaceInstance = Schema.decodeEffect(UsineConfig)({
    version: 2,
    projects: [{ id: workspace, name: "Workspace", repositories: [repositoryName] }],
    repos: [{ name: repositoryName }],
  }).pipe(
    Effect.map((config) =>
      LoadedInstance.make({
        config,
        agents: [],
        invalidAgents: [],
        loops: [],
        quarantinedLoops: [],
        warnings: [],
      }),
    ),
    Effect.orDie,
  );
  const card = BoardTaskView.make({
    ...pullRequestLink,
    repository: repositoryName,
    items: [pullRequestLink],
    ...boardRunSummary([summary], summary, [pullRequestLink]),
    runContext: [summary],
    run: summary,
    pullRequest: null,
    needsYou: false,
    loops: [],
    usage: TaskUsageView.make({
      durationMillis: 0,
      runningSince: [],
      unmeasured: 0,
      tokens: TokenCount.make(0),
      pools: [],
      cost: null,
    }),
  });
  const [project] = overview.projects;
  assert(project !== undefined);
  const boardProject = ProjectView.make({
    ...project,
    board: BoardView.make({
      failures: [],
      lanes: [
        ReadOnlyBoardLaneView.make({
          id: BoardLaneId.make("Review"),
          name: LaneName.make("Review"),
          origin: "authored",
          sources: [StateLaneSource.make({ state: "pr-open" })],
          items: [card],
          totalItems: 1,
        }),
      ],
    }),
  });
  /** The fields that the server adds to every need, with its dismissal allowed. */
  const completion = (id: string) => ({
    id,
    attention: AttentionKey.make({ id, revision: AttentionRevision.make("1") }),
    projects: [workspace],
    notice: Notice.make({
      code: MessageCode.make("usine.test_need"),
      data: {},
      severity: "information",
      title: id,
      message: id,
      actions: [],
    }),
  });
  const dismissal = { dismissNeed: allowed, undoDismissNeed: allowed };
  const ask = CycleBudgetAsk.make({
    id: CycleBudgetAskId.make("ask-31"),
    itemKey: run.itemKey,
    repository: repositoryName,
    loop: workspaceLoop,
    limit: CycleLimit.make(3),
    counts: [
      LoopCycleCount.make({
        loop: workspaceLoop,
        admitted: CycleCount.make(3),
        completed: CycleCount.make(3),
      }),
    ],
  });
  const pausedWorker = WorkerPausedNeed.make({
    ...completion("worker-paused:local"),
    worker: WorkerName.make("local"),
    can: dismissal,
  });
  /** A need of each kind whose `can` has its own branch, every entry allowed by its state. */
  const moreNeeds: ReadonlyArray<NeedView> = [
    RunFailureNeed.make({
      ...completion(`failure:${runId}`),
      repository: repositoryName,
      runId,
      loop: workspaceLoop,
      failure: InfraFailureView.make({ message: "Worker disconnected" }),
      can: {
        ...dismissal,
        retry: allowed,
        resolveFailure: allowed,
        applyCiLabels: allowed,
        pickOutcome: allowed,
      },
    }),
    CycleBudgetNeed.make({
      ...completion("cycle-budget:ask-31"),
      ask,
      itemLabel: "basaltbytes/usine#31",
      itemUrl: null,
      can: { ...dismissal, resetCycleBudget: allowed },
    }),
    UnconfiguredWorkerNeed.make({
      ...completion("unconfigured-worker:old"),
      worker: WorkerName.make("old"),
      attempts: 1,
      running: 0,
      can: { ...dismissal, discardLeftovers: allowed },
    }),
    pausedWorker,
  ];
  const callerOverview = ReadyOverview.make({
    ...overview,
    projects: [boardProject],
    loops: overview.loops.map((loop) => LoopView.make({ ...loop, name: workspaceLoop })),
    needsYou: [...overview.needsYou, ...moreNeeds],
    dismissedNeeds: [pausedWorker],
  });
  const stalled = (reason: StalledItemView["reason"]) =>
    StalledItemView.make({
      repository: repositoryName,
      loop: workspaceLoop,
      item: pullRequestLink,
      reason,
    });
  const stalledDesk = DeskView.make({
    ...desk,
    running: [
      RunningAttemptView.make({
        run: summary,
        attempt: AttemptSummaryView.make({
          id: AttemptId.make("attempt/2"),
          number: AttemptNumber.make(1),
          worker: WorkerName.make("local"),
          workerAccess: LocalWorkerAccess.make(),
          brain: run.agentBrain,
          agent: agentName,
          operatorIntervened: false,
          startedAt: "2026-09-01T12:00:00.000Z",
          outcome: null,
          endedAt: null,
          salvage: null,
        }),
        item: pullRequestLink,
        lastActivityAt: null,
        warnings: [],
      }),
    ],
    notMoving: [
      stalled(LoopPausedView.make({})),
      stalled(CycleBudgetUsedUpView.make({ ask })),
      stalled(RunFailedView.make({ run: summary, agentChangedSinceConfigurationFailure: false })),
    ],
    lastOutcomes: [
      ClosedRunView.make({
        run: summary,
        item: pullRequestLink,
        closedAt: "2026-09-01T13:00:00.000Z",
      }),
    ],
  });
  const brief = RunBriefView.make({
    run: summary,
    task: TextExcerptView.make({ text: run.task, length: run.task.length }),
    resultMessage: null,
    report: null,
    eventDedupKey: "issue:31",
    agentDefinitionChanged: false,
    worker: null,
    settledItemState: null,
    duration: RunDurationView.make({ endedMillis: 0, runningSince: null, unmeasured: 0 }),
    usage: { tokens: TokenCount.make(0), pools: [] },
    unconfirmedStop: null,
    machine: null,
  });
  const projectKey = ConfigurationEntityKey.make({
    kind: "project",
    identifier: ConfigurationEntityId.make("workspace"),
  });
  const editor = Layer.mock(ConfigurationEditor)({
    entity: (request) =>
      Effect.succeed(
        ConfigurationEntityView.make({
          key: request.kind === "project" ? projectKey : loopKey,
          value: {},
          text: "",
          number: ConfigurationRevisionNumber.make(1),
          can: { replaceConfigurationEntity: allowed, deleteConfigurationEntity: allowed },
        }),
      ),
    revisionDetail: (number) =>
      Effect.succeed(
        ConfigurationRevisionDetailView.make({
          number,
          actor: null,
          time: DateTime.makeUnsafe(0),
          message: null,
          entities: [loopKey],
          changes: [],
          can: { revertConfigurationRevision: allowed },
        }),
      ),
  });

  /**
   * Serves the operator routes for a caller with `grants` and the operation ceiling `ceiling`,
   * over a backend whose repository is in the `workspace` project, whose board holds a
   * pull-request card, and whose merge refuses a moved head. Each merge check that the backend
   * answers is recorded in `mergeChecks`. The caller is a member when `member` is set.
   */
  const callerApp = (
    grants: ReadonlyArray<PermissionGrant>,
    ceiling: Option.Option<ReadonlyArray<OperationId>>,
    mergeChecks: Array<GitHubItemNumber> = [],
    member = false,
  ) =>
    HttpRouter.toWebHandler(
      operatorRoutes.pipe(
        HttpRouter.provideRequest(
          Layer.mergeAll(
            Layer.effect(
              Operator,
              Effect.map(Operator, (service) => ({
                ...service,
                viewer: testViewer(workspaceInstance),
                overview: Effect.succeed(callerOverview),
                desk: Effect.succeed(stalledDesk),
                brief: () => Effect.succeed(brief),
                mergeCheck: (_repository: RepositoryName, number: GitHubItemNumber) =>
                  Effect.sync(() => {
                    mergeChecks.push(number);
                    return PullRequestMergeCheckView.make({
                      pullRequest: number,
                      head: readHead,
                      method: "squash",
                      can: { merge: allowed },
                    });
                  }),
                mergePullRequest: (merge: PullRequestMerge) =>
                  Effect.fail(
                    MergeRefusedError.make({
                      repository: merge.repository,
                      pullRequest: merge.pullRequest,
                      refusal: HeadMoved.make({ expected: merge.head, actual: movedHead }),
                    }),
                  ),
              })),
            ).pipe(Layer.provide(backend)),
            editor,
            Layer.succeed(RequestPermissions, grants),
            Layer.succeed(RequestOperations, ceiling),
            Layer.succeed(RequestMember, member ? Option.some(alice) : Option.none()),
          ),
        ),
      ),
      { disableLogger: true },
    );

  /** Returns the entry of the button of the core's operation `operation` among `actions`. */
  const buttonCan = (actions: ReadonlyArray<Action> | undefined, operation: string) => {
    const found = actions?.find(
      (action): action is OperationAction =>
        action._tag === "Operation" && action.operation === operation,
    );
    return found?.can;
  };

  const read = <A>(
    handler: (request: Request) => Promise<Response>,
    path: string,
    schema: Schema.Codec<A, unknown, never>,
  ) =>
    Effect.gen(function* () {
      const response = yield* Effect.promise(() => handler(new Request(`http://localhost${path}`)));
      const text = yield* Effect.promise(() => response.text());
      assert.strictEqual(response.status, 200, `${path}: ${text}`);
      return yield* Schema.decodeEffect(schema.pipe(Schema.toCodecJson, Schema.fromJsonString))(
        text,
      );
    });

  /** Asserts that `entry` is refused because the caller lacks a permission. */
  const deniedAccess = (entry: Can | undefined, label: string) => {
    assert(entry !== undefined && !entry.allowed, `${label} is allowed`);
    assert.strictEqual(entry.reason.code, "access.denied", label);
  };

  it.live("refuses every action of every read to a member who may only read", () =>
    Effect.gen(function* () {
      const reader = callerApp(readOnWorkspace, Option.none());
      yield* Effect.addFinalizer(() => Effect.promise(() => reader.dispose()));

      const full = yield* read(reader.handler, "/api/views/overview", ReadyOverview);
      const [readProject] = full.projects;
      assert(readProject !== undefined);
      deniedAccess(readProject.runs?.[0]?.can.approve, "the project's run approve");
      deniedAccess(readProject.can.createEntity.loop, "the project's createEntity.loop");
      deniedAccess(readProject.can.converse, "the project's converse");
      const readCard = readProject.board.lanes[0]?.items[0];
      deniedAccess(readCard?.can.move, "the card's move");
      deniedAccess(readCard?.run?.can.approve, "the card's run approve");
      deniedAccess(full.loops[0]?.can.unpause, "the loop's unpause");
      const need = full.needsYou[0];
      assert(need?._tag === "ApprovalNeed");
      deniedAccess(need.can.approve, "the need's approve");
      deniedAccess(need.can.dismissNeed, "the need's dismissNeed");
      const needOf = <Tag extends NeedView["_tag"]>(tag: Tag) => {
        const found = full.needsYou.find(
          (candidate): candidate is Extract<NeedView, { readonly _tag: Tag }> =>
            candidate._tag === tag,
        );
        assert(found !== undefined, `no ${tag}`);
        return found;
      };
      deniedAccess(needOf("RunFailureNeed").can.retry, "the run failure's retry");
      deniedAccess(needOf("CycleBudgetNeed").can.resetCycleBudget, "the cycle budget's reset");
      deniedAccess(
        needOf("UnconfiguredWorkerNeed").can.discardLeftovers,
        "the unconfigured worker's discardLeftovers",
      );
      deniedAccess(needOf("WorkerPausedNeed").can.dismissNeed, "the paused worker's dismissNeed");
      deniedAccess(buttonCan(need.notice.actions, "usine.approve"), "the need's Approve button");
      deniedAccess(
        buttonCan(needOf("CycleBudgetNeed").notice.actions, "usine.reset_cycle_budget"),
        "the cycle budget's Reset button",
      );
      deniedAccess(
        buttonCan(needOf("UnconfiguredWorkerNeed").notice.actions, "usine.discard_leftovers"),
        "the unconfigured worker's Discard button",
      );
      deniedAccess(
        full.dismissedNeeds[0]?.can.undoDismissNeed,
        "the dismissed need's undoDismissNeed",
      );
      deniedAccess(readCard?.runContext[0]?.can.approve, "the card's run context approve");

      const projectRead = yield* read(reader.handler, "/api/views/projects/workspace", ProjectView);
      deniedAccess(projectRead.can.createEntity.label, "the project read's createEntity.label");
      deniedAccess(projectRead.board.lanes[0]?.items[0]?.can.move, "the project read's card move");

      const laneRead = yield* read(
        reader.handler,
        "/api/projects/workspace/lanes/Review/items",
        Schema.Struct({ items: Schema.Array(BoardTaskView) }),
      );
      deniedAccess(laneRead.items[0]?.can.move, "the lane page's card move");
      deniedAccess(laneRead.items[0]?.run?.can.approve, "the lane page's run approve");

      const detailRead = yield* read(reader.handler, `/api/views/runs/${runId}`, RunDetailView);
      deniedAccess(detailRead.run.can.cancel, "the run detail's cancel");
      const briefRead = yield* read(reader.handler, `/api/runs/${runId}`, RunBriefView);
      deniedAccess(briefRead.run.can.approve, "the run brief's approve");

      const taskPage = yield* read(
        reader.handler,
        `/api/views/tasks/${repositoryName}/31`,
        TaskPageView,
      );
      deniedAccess(taskPage.runs[0]?.can.approve, "the task page's run approve");
      const fullTask = yield* read(
        reader.handler,
        `/api/views/tasks/${repositoryName}/31/history`,
        TaskView,
      );
      deniedAccess(fullTask.runs[0]?.can.approve, "the task's run approve");
      const taskRuns = yield* read(
        reader.handler,
        `/api/projects/${repositoryName}/tasks/31/runs`,
        Schema.Struct({ runs: Schema.Array(RunSummaryView) }),
      );
      deniedAccess(taskRuns.runs[0]?.can.approve, "the task runs page's approve");

      const deskRead = yield* read(reader.handler, "/api/views/desk", DeskView);
      const stall = deskRead.notMoving[0]?.reason;
      assert(stall?._tag === "LoopPaused");
      deniedAccess(stall.can.unpause, "the stalled item's unpause");
      const stallButton = deskRead.notMoving[0]?.action;
      assert(stallButton?._tag === "Operation" && stallButton.operation === "usine.unpause");
      deniedAccess(stallButton.can, "the stalled item's Resume button");
      const budget = deskRead.notMoving[1]?.reason;
      assert(budget?._tag === "CycleBudgetUsedUp");
      deniedAccess(budget.can.resetCycleBudget, "the used-up budget's reset");
      const failed = deskRead.notMoving[2]?.reason;
      assert(failed?._tag === "RunFailed");
      deniedAccess(failed.run.can.approve, "the failed stall's run approve");
      deniedAccess(deskRead.running[0]?.run.can.approve, "the running run's approve");
      deniedAccess(deskRead.lastOutcomes[0]?.run.can.approve, "the last outcome's approve");

      const configuration = yield* read(
        reader.handler,
        "/api/views/configuration",
        ConfigurationView,
      );
      deniedAccess(configuration.workers[0]?.can.runPreflight, "the worker's runPreflight");

      const entity = yield* read(
        reader.handler,
        "/api/configuration/entities/loop/workspace%2Freview-issue",
        ConfigurationEntityView,
      );
      deniedAccess(entity.can.replaceConfigurationEntity, "the entity's replace");
      deniedAccess(entity.can.deleteConfigurationEntity, "the entity's delete");

      const revision = yield* read(
        reader.handler,
        "/api/configuration/revisions/1",
        ConfigurationRevisionDetailView,
      );
      deniedAccess(revision.can.revertConfigurationRevision, "the revision's revert");
    }),
  );

  it.live("refuses what a token's operation ceiling leaves out, and keeps the rest", () =>
    Effect.gen(function* () {
      const token = callerApp(
        administratorPermissions,
        Option.some([
          ...operatorReads,
          ...Object.keys(viewsPermissions).map((view) => OperationId.make(`views.${view}`)),
          OperationId.make("operator.approve"),
          OperationId.make("operator.workers"),
        ]),
      );
      yield* Effect.addFinalizer(() => Effect.promise(() => token.dispose()));
      const notGranted = (name: keyof typeof operatorPermissions) => {
        const permission = operatorPermissions[name];
        assert(permission !== "public");
        return refused(operationNotGranted(`operator.${name}`, permission));
      };

      const full = yield* read(token.handler, "/api/views/overview", ReadyOverview);
      const tokenRun = full.projects[0]?.runs?.[0];
      assert(tokenRun !== undefined);
      assert.deepStrictEqual(tokenRun.can.approve, { allowed: true });
      assert.deepStrictEqual(tokenRun.can.cancel, notGranted("cancel"));
      assert.deepStrictEqual(
        full.projects[0]?.board.lanes[0]?.items[0]?.can.move,
        notGranted("moveProjectItem"),
      );
      assert.deepStrictEqual(full.loops[0]?.can.unpause, notGranted("unpause"));
      // A button calls the operations route, which a credential without a member can't call.
      const approveButton = buttonCan(full.needsYou[0]?.notice.actions, "usine.approve");
      assert.deepStrictEqual(
        approveButton,
        refused(coreMessage("auth.member_required", { action: "call_operation" })),
      );
      assert(approveButton?.allowed === false);
      assert.strictEqual(
        approveButton.reason.message,
        "Sign in as a member to run this operation.",
      );

      const check = yield* read(
        token.handler,
        `/api/projects/basaltbytes/usine/pulls/${pullRequestNumber}/merge`,
        PullRequestMergeCheckView,
      );
      assert.deepStrictEqual(check.can.merge, notGranted("mergePullRequest"));

      const configuration = yield* read(
        token.handler,
        "/api/views/configuration",
        ConfigurationView,
      );
      assert.deepStrictEqual(
        configuration.workers[0]?.can.runPreflight,
        notGranted("runWorkerPreflight"),
      );

      const workers = yield* read(
        token.handler,
        "/api/workers",
        Schema.Struct({ workers: ConfigurationView.fields.workers }),
      );
      assert.deepStrictEqual(
        workers.workers[0]?.can.runPreflight,
        notGranted("runWorkerPreflight"),
      );
    }),
  );

  it.live(
    "allows a button only to a member whose token may call the operations route and the endpoint",
    () =>
      Effect.gen(function* () {
        const reads = [
          ...operatorReads,
          ...Object.keys(viewsPermissions).map((view) => OperationId.make(`views.${view}`)),
        ];
        const approve = OperationId.make("operator.approve");
        const route = OperationId.make("operations.callOperation");
        const approveButton = (ceiling: Option.Option<ReadonlyArray<OperationId>>) =>
          Effect.gen(function* () {
            const app = callerApp(administratorPermissions, ceiling, [], true);
            yield* Effect.addFinalizer(() => Effect.promise(() => app.dispose()));
            const full = yield* read(app.handler, "/api/views/overview", ReadyOverview);
            return buttonCan(full.needsYou[0]?.notice.actions, "usine.approve");
          });
        const session = yield* approveButton(Option.none());
        assert.deepStrictEqual(session, allowed);
        const both = yield* approveButton(Option.some([...reads, approve, route]));
        assert.deepStrictEqual(both, allowed);
        const withoutRoute = yield* approveButton(Option.some([...reads, approve]));
        assert.deepStrictEqual(
          withoutRoute,
          refused(operationNotGranted("operations.callOperation", "read")),
        );
        const withoutEndpoint = yield* approveButton(Option.some([...reads, route]));
        assert.deepStrictEqual(
          withoutEndpoint,
          refused(operationNotGranted("operator.approve", "operate")),
        );
      }),
  );

  it.live("answers each entry on the scope of its object", () =>
    Effect.gen(function* () {
      const member = callerApp(
        (["read", "operate", "maintain"] as const).map((permission) =>
          PermissionGrant.make({ permission, scope: ProjectScope.make({ project: workspace }) }),
        ),
        Option.none(),
      );
      yield* Effect.addFinalizer(() => Effect.promise(() => member.dispose()));
      const yes = { allowed: true };

      const full = yield* read(member.handler, "/api/views/overview", ReadyOverview);
      const [memberProject] = full.projects;
      assert(memberProject !== undefined);
      assert.deepStrictEqual(memberProject.board.lanes[0]?.items[0]?.can.move, yes);
      assert.deepStrictEqual(memberProject.runs?.[0]?.can.approve, yes);
      assert.deepStrictEqual(memberProject.can.createEntity.loop, yes);
      assert.deepStrictEqual(memberProject.can.createEntity.label, yes);
      assert.deepStrictEqual(full.loops[0]?.can.unpause, yes);
      // A need's dismissal is an instance operation, whatever the need's subject.
      const instanceAdmin = refused(
        accessDenied("admin", InstanceScope.make(), "operator.dismissNeed"),
      );
      for (const need of full.needsYou)
        assert.deepStrictEqual(need.can.dismissNeed, instanceAdmin, need._tag);
      const budget = full.needsYou.find((need) => need._tag === "CycleBudgetNeed");
      assert(budget?._tag === "CycleBudgetNeed");
      assert.deepStrictEqual(budget.can.resetCycleBudget, yes);

      const deskRead = yield* read(member.handler, "/api/views/desk", DeskView);
      const paused = deskRead.notMoving[0]?.reason;
      assert(paused?._tag === "LoopPaused");
      assert.deepStrictEqual(paused.can.unpause, yes);

      // A project's maintainer may change its lanes; deleting it needs instance admin.
      const project = yield* read(
        member.handler,
        "/api/configuration/entities/project/workspace",
        ConfigurationEntityView,
      );
      assert.deepStrictEqual(project.can.replaceConfigurationEntity, yes);
      assert.deepStrictEqual(
        project.can.deleteConfigurationEntity,
        refused(accessDenied("admin", InstanceScope.make(), "operator.deleteConfigurationEntity")),
      );
    }),
  );

  it.live("reads a board of pull-request cards without a merge check or a merge entry", () =>
    Effect.gen(function* () {
      const mergeChecks: Array<GitHubItemNumber> = [];
      const admin = callerApp(administratorPermissions, Option.none(), mergeChecks);
      yield* Effect.addFinalizer(() => Effect.promise(() => admin.dispose()));
      for (const view of ["/api/views/projects/workspace/board", "/api/views/projects/workspace"]) {
        const board = yield* read(
          admin.handler,
          view,
          Schema.Struct({
            board: Schema.Struct({
              lanes: Schema.Array(Schema.Struct({ items: Schema.Array(BoardTaskView) })),
            }),
          }),
        );
        const lane = yield* read(
          admin.handler,
          "/api/projects/workspace/lanes/Review/items",
          Schema.Struct({ items: Schema.Array(BoardTaskView) }),
        );
        const cards = [...board.board.lanes.flatMap(({ items }) => items), ...lane.items];
        assert.isAbove(cards.length, 0, view);
        for (const read of cards) {
          assert.strictEqual(read.kind, "pr");
          assert.deepStrictEqual(Object.keys(read.can), ["move"]);
        }
      }
      assert.deepStrictEqual(mergeChecks, []);
    }),
  );

  it.live("answers a refused merge with the refusal's code, data, and sentence", () =>
    Effect.gen(function* () {
      const admin = callerApp(administratorPermissions, Option.none());
      yield* Effect.addFinalizer(() => Effect.promise(() => admin.dispose()));
      const response = yield* Effect.promise(() =>
        admin.handler(
          new Request(
            `http://localhost/api/projects/basaltbytes/usine/pulls/${pullRequestNumber}/merge`,
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: jsonKey({ head: readHead }),
            },
          ),
        ),
      );
      const body: unknown = yield* Effect.promise(() => response.json());
      assert.strictEqual(response.status, 409, jsonKey(body));
      assert.deepStrictEqual(body, {
        code: "merge.head_moved",
        data: { expected: readHead, actual: movedHead },
        message: `The head moved from ${readHead} to ${movedHead}. Read the new commits before you merge.`,
      });
    }),
  );
});

const testServer = Effect.gen(function* () {
  const context = yield* Layer.build(NodeHttpServer.layerTest);
  const server = Context.get(context, HttpServer.HttpServer);
  const address = server.address;
  if (address._tag === "UnixPathAddress") return yield* Effect.die("Expected TCP");
  return { context, url: `http://localhost:${address.port}` };
});

it.live.each(["Approve", "Deny"])(
  "signs in with a link and submits %s from the browser authorization page",
  (decision) =>
    Effect.gen(function* () {
      const api = yield* testServer;
      const services = yield* authFixture([alice], alice, undefined, undefined, [], api.url);
      yield* Layer.merge(
        authenticatedRoutes(services).routes,
        securityMiddleware(services.authentication),
      ).pipe(HttpRouter.serve, Layer.provide(Layer.succeedContext(api.context)), Layer.build);
      const page = yield* browserPage;
      const link = yield* services.authentication.link;
      const verifier = "v".repeat(43);
      const returnTo = "http://127.0.0.1:8123/return";
      const created = yield* Effect.promise(() =>
        page.request.post(api.url + "/api/auth/app/requests", {
          data: { name: "test app", challenge: verifierChallenge(verifier), returnTo },
        }),
      );
      const result = yield* Effect.promise(() => created.json());
      const { request } = yield* Schema.decodeUnknownEffect(
        Schema.Struct({ request: Schema.String }),
      )(result);
      yield* Effect.promise(() =>
        page.route(returnTo + "**", (route) => route.fulfill({ body: "Done" })),
      );
      const authorize = api.url + "/api/auth/app/authorize";
      yield* Effect.promise(() => page.goto(authorize + "?request=" + request));
      yield* Effect.promise(() => page.getByRole("textbox").fill(link));
      const submit = (name: string, url: string) =>
        Effect.promise(() =>
          Promise.all([page.waitForResponse(url), page.getByRole("button", { name }).click()]),
        );
      const [signed] = yield* submit("Sign in", authorize + "/sign-in");
      assert.equal(signed.status(), 303);
      const [decided] = yield* submit(decision, authorize);
      assert.equal(decided.status(), 200);
      yield* Effect.promise(() => page.waitForURL(returnTo + "**"));
      const params = new URL(page.url()).searchParams;
      assert.equal(params.get("request"), request);
      if (decision === "Deny") {
        assert.equal(params.get("error"), "denied");
        assert.isFalse(params.has("code"));
        return;
      }
      const exchanged = yield* Effect.promise(() =>
        page.request.post(api.url + "/api/auth/app/token", {
          data: { code: params.get("code"), verifier },
        }),
      );
      assert.equal(exchanged.status(), 200);
      const issued = yield* Effect.promise(() => exchanged.json());
      yield* Schema.decodeUnknownEffect(Schema.Struct({ token: Schema.NonEmptyString }))(issued);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  45000,
);

it.live(
  "signs in, refreshes the overview and writes from a separate same-site static host",
  () =>
    Effect.gen(function* () {
      const api = yield* testServer;
      const ui = yield* testServer;
      const services = yield* authFixture(
        [alice],
        alice,
        () => administratorPermissions,
        (store) => store,
        [],
        api.url,
        Option.some(ui.url),
      );
      const context = yield* Layer.build(changeBusLayer);
      const bus = Context.get(context, ChangeBus);
      const listener = yield* startupListener("test").pipe(Effect.provideContext(api.context));
      yield* Layer.build(
        serverLayer(backend, undefined, listener, services).pipe(
          Layer.provide(apiCatalogs),
          Layer.provide(Layer.succeed(ChangeBus, bus)),
        ),
      );
      yield* listener.started;
      yield* staticRoutes(
        fileURLToPath(new URL("../../web/dist", import.meta.url)),
        api.url,
        webSecurityHeaders(api.url),
      ).pipe(HttpRouter.serve, Layer.provide(Layer.succeedContext(ui.context)), Layer.build);
      const page = yield* browserPage;
      const link = yield* services.authentication.link;
      assert.isTrue(link.startsWith(ui.url + "/sign-in"));
      const navigation = api.url + "/api/views/navigation";
      const connected = page.waitForResponse(
        (r) => r.url() === api.url + "/api/changes" && r.status() === 200,
      );
      yield* Effect.promise(() => page.goto(link));
      yield* Effect.promise(() => connected);
      const signOut = page.getByRole("button", { name: "Sign out" });
      yield* Effect.promise(() => signOut.waitFor());
      const refreshed = page.waitForResponse((r) => r.url() === navigation && r.status() === 200);
      yield* bus.publish([
        { audience: InstanceScope.make(), target: { kind: "navigation", id: "instance" } },
      ]);
      yield* Effect.promise(() => refreshed);
      const signedOut = page.waitForResponse(api.url + "/api/auth/sign-out");
      yield* Effect.promise(() => signOut.click());
      const response = yield* Effect.promise(() => signedOut);
      assert.equal(response.status(), 200);
      assert.isNotEmpty(response.request().headers()["x-usine-csrf"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  45000,
);
