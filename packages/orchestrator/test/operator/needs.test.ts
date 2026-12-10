import { assert, describe, it } from "@effect/vitest";
import {
  GitHubUserId,
  PermissionGrant,
  ProjectScope,
  RequestPermissions,
  RoleBinding,
  administratorPermissions,
} from "@usine/core/access";
import { BillingPool } from "@usine/core/agent/pool";
import { PoolLogin } from "@usine/core/agent/session";
import { Harness, ModelId } from "@usine/core/agent/brain";
import { AgentName } from "@usine/core/agent";
import { AttemptId, AttemptNumber, CapacityGroup } from "@usine/core/attempt";
import { CheckRunName } from "@usine/core/check-run";
import { ConfigFileError, InstancePath } from "@usine/core/configuration";
import {
  CycleBudgetAsk,
  CycleBudgetAskId,
  CycleCount,
  CycleLimit,
  LoopCycleCount,
} from "@usine/core/cycle-budget";
import type { NoticeSeverity } from "@usine/core/display";
import { ItemKey } from "@usine/core/item";
import { GitHubLabelName } from "@usine/core/label";
import { LoopName } from "@usine/core/loop";
import { ProjectId } from "@usine/core/project";
import { RepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { ReleaseVersion, UpgradeWait } from "@usine/core/upgrade";
import { BotLogin, WorkerCredentialHolder, WorkerName } from "@usine/core/worker";
import { UsineConfig } from "@usine/config/factory";
import { LoadedInstance } from "@usine/config/instance";
import { BoardProjectionError, BoardView } from "@usine/api/board";
import {
  LabelPreflightFinding,
  type NeedView,
  RepositoryPollFailure,
  ScheduleAgentFailure,
} from "@usine/api/needs";
import { ProjectView, ReadyOverview } from "@usine/api/overview";
import { AgentFailureView } from "@usine/api/run";
import { DateTime, Effect, Option, Schema } from "effect";
import { AppId } from "@usine/github/github-app";
import { AppCredentialsRejected, AppRepositoryNotSelected } from "@usine/github/diagnosis";
import { GitHubAccount } from "@usine/github/account";
import { filterOverview } from "../../src/operator/access.ts";
import { partitionNeeds, projectAttention } from "../../src/operator/attention.ts";
import { accessCheckNeeds, accessNeeds } from "../../src/operator/github-access/projection.ts";
import {
  ApprovalFact,
  BoardProjectionFact,
  CheckRunsWithheldFact,
  ConfigFileFact,
  CycleBudgetFact,
  GitHubTokenFact,
  type NeedFact,
  PollFailureFact,
  PoolLimitFact,
  PreflightFindingFact,
  ProviderCapacityFact,
  RunFailureFact,
  ScheduleFailureFact,
  UnconfiguredWorkerFact,
  UnconfirmedStopFact,
  UnresponsiveWorkerFact,
  UpgradeDrainFact,
  WebhookSilenceFact,
  WorkerGatewayFact,
  WorkerPausedFact,
  WorkerPreflightFact,
  WorkerQuotaFact,
} from "../../src/operator/needs/fact.ts";
import { accessReport, personalApp } from "../support/github-access.ts";

const alphaRepository = RepositoryName.make("acme/alpha");
const betaRepository = RepositoryName.make("acme/beta");
const alpha = ProjectId.make("alpha");
const beta = ProjectId.make("beta");

const project = (id: ProjectId, repository: RepositoryName) =>
  ProjectView.make({
    id,
    name: id,
    repositories: [repository],
    repository,
    status: "clear",
    runs: [],
    board: BoardView.make({ failures: [], lanes: [] }),
    preflightFindings: [],
  });
const projects = [project(alpha, alphaRepository), project(beta, betaRepository)];

const since = "2026-12-01T10:00:00.000Z";
const token = GitHubTokenFact.make({
  id: "github-token",
  message: "GitHub refused the token: Bad credentials.",
  since,
});
const [credentialsRejected] = accessNeeds(
  Option.some(
    accessReport([
      AppCredentialsRejected.make({ appId: AppId.make(42), status: 401, reason: "" }),
    ]),
  ),
);
const [betaNotSelected] = accessNeeds(
  Option.some(
    accessReport([
      AppRepositoryNotSelected.make({
        app: personalApp,
        account: GitHubAccount.make({ login: "acme", type: "Organization" }),
        repository: betaRepository,
        settingsUrl: "https://github.com/organizations/acme/settings/installations/1",
      }),
    ]),
  ),
);
const [checksFailing] = accessCheckNeeds(
  Option.some({
    errorTag: "GitHubApiError",
    message: "GitHub answered 502",
    since: DateTime.makeUnsafe(since),
    failures: 3,
  }),
);

const complete = (facts: ReadonlyArray<NeedFact>) => partitionNeeds(facts, [], projects).needsYou;
const projectsOf = (facts: ReadonlyArray<NeedFact>) =>
  complete(facts).map((need) => [need._tag, need.projects] as const);
const statuses = (needs: ReadonlyArray<NeedView>, shown: ReadonlyArray<ProjectView> = projects) =>
  projectAttention(shown, needs).map(({ id, status }) => [id, status] as const);

describe("needProjects", () => {
  it("a token need lists every project, and each project's status counts it", () => {
    const needs = complete([token]);
    assert.deepStrictEqual(
      needs.map(({ projects: affected }) => affected),
      [[alpha, beta]],
    );
    assert.deepStrictEqual(statuses(needs), [
      [alpha, "needs-you"],
      [beta, "needs-you"],
    ]);
  });

  it("an access need whose problem names no repository lists every project, a failing access check lists every project, and an access need that names a repository lists that repository's project only", () => {
    assert(
      credentialsRejected !== undefined &&
        betaNotSelected !== undefined &&
        checksFailing !== undefined,
    );
    assert.deepStrictEqual(projectsOf([credentialsRejected, checksFailing, betaNotSelected]), [
      ["GitHubAccessNeed", [alpha, beta]],
      ["GitHubAccessCheckFailedNeed", [alpha, beta]],
      ["GitHubAccessNeed", [beta]],
    ]);
    assert.deepStrictEqual(statuses(complete([betaNotSelected])), [
      [alpha, "clear"],
      [beta, "needs-you"],
    ]);
  });

  it.effect(
    "a member without `admin` receives no token need, and none of their projects is marked for it",
    () =>
      Effect.gen(function* () {
        const config = yield* Schema.decodeEffect(UsineConfig)({
          version: 2,
          repos: [{ name: alphaRepository }, { name: betaRepository }],
          projects: [
            { id: "alpha", name: "Alpha", repositories: [alphaRepository] },
            { id: "beta", name: "Beta", repositories: [betaRepository] },
          ],
        });
        const instance = LoadedInstance.make({
          config,
          agents: [],
          invalidAgents: [],
          loops: [],
          quarantinedLoops: [],
          warnings: [],
        });
        const needsYou = complete([token]);
        const view = ReadyOverview.make({
          projects: projectAttention(projects, needsYou),
          loops: [],
          needsYou,
          webPages: "all",
        });
        const viewer = RoleBinding.make({
          name: "alpha-viewer",
          member: GitHubUserId.make(7),
          role: "viewer",
          scope: ProjectScope.make({ project: alpha }),
        });
        const read = (grants: ReadonlyArray<PermissionGrant>) =>
          filterOverview(instance, view).pipe(Effect.provideService(RequestPermissions, grants));

        const member = yield* read(viewer.permissions);
        assert.deepStrictEqual(member.needsYou, []);
        assert.deepStrictEqual(statuses(member.needsYou, member.projects), [[alpha, "clear"]]);
        assert.deepStrictEqual(
          member.projects.map(({ id, status }) => [id, status]),
          [[alpha, "clear"]],
        );

        const administrator = yield* read(administratorPermissions);
        assert.deepStrictEqual(
          administrator.needsYou.map(({ _tag }) => _tag),
          ["GitHubTokenNeed"],
        );
        assert.deepStrictEqual(
          administrator.projects.map(({ id, status }) => [id, status]),
          [
            [alpha, "needs-you"],
            [beta, "needs-you"],
          ],
        );
      }),
  );
});

/** The severity of each need kind, from what it means for work. */
const severities = {
  RunFailureNeed: "error",
  UnconfirmedStopNeed: "error",
  GitHubAccessNeed: "error",
  GitHubTokenNeed: "error",
  ConfigFileNeed: "error",
  UnconfiguredWorkerNeed: "error",
  WorkerPreflightNeed: "error",
  WorkerGatewayNeed: "error",
  UnresponsiveWorkerNeed: "error",
  BoardProjectionNeed: "error",
  PollFailureNeed: "error",
  ScheduleFailureNeed: "error",
  GitHubAccessCheckFailedNeed: "warning",
  PreflightFindingNeed: "warning",
  WebhookSilenceNeed: "warning",
  CheckRunsWithheldNeed: "warning",
  WorkerQuotaNeed: "warning",
  WorkerPausedNeed: "warning",
  PoolLimitNeed: "warning",
  ProviderCapacityNeed: "warning",
  UpgradeDrainNeed: "warning",
  ApprovalNeed: "information",
  CycleBudgetNeed: "information",
} satisfies Record<NeedView["_tag"], NoticeSeverity>;

const runId = RunId.make("run-1");
const loop = LoopName.make("alpha/implement");
const worker = WorkerName.make("local");
const itemKey = ItemKey.make("github:acme/alpha:7");

/** One fact of each need kind. */
const everyKind = (): ReadonlyArray<NeedFact> => {
  assert(
    credentialsRejected !== undefined && checksFailing !== undefined,
    "the access needs are built",
  );
  return [
    credentialsRejected,
    checksFailing,
    token,
    UpgradeDrainFact.make({
      id: "upgrade-drain",
      wait: UpgradeWait.make({
        target: ReleaseVersion.make("0.11.0"),
        since: DateTime.makeUnsafe(since),
      }),
      deferredRuns: 2,
    }),
    ProviderCapacityFact.make({
      id: "capacity",
      group: CapacityGroup.make({
        harness: Harness.make("claude"),
        model: ModelId.make("claude-sonnet-4-6"),
        holder: WorkerCredentialHolder.make({ worker }),
      }),
      message: "Rate limited.",
      since,
      nextTryAt: since,
      waitingRuns: 1,
    }),
    WebhookSilenceFact.make({
      id: "webhook-silence",
      startedAt: since,
      publicUrl: "https://usine.example.com/webhooks/github",
    }),
    CheckRunsWithheldFact.make({
      id: "check-runs",
      loop,
      check: CheckRunName.make("usine/review"),
      reason: "withheld",
      login: BotLogin.make("usine-acme[bot]"),
    }),
    CycleBudgetFact.make({
      id: "cycle-budget",
      ask: CycleBudgetAsk.make({
        id: CycleBudgetAskId.make("ask"),
        itemKey,
        repository: alphaRepository,
        loop,
        limit: CycleLimit.make(3),
        counts: [
          LoopCycleCount.make({
            loop,
            admitted: CycleCount.make(3),
            completed: CycleCount.make(3),
          }),
        ],
      }),
      itemLabel: "acme/alpha#7",
      itemUrl: "https://github.com/acme/alpha/issues/7",
    }),
    ApprovalFact.make({ id: "approval", repository: alphaRepository, runId, loop, item: null }),
    BoardProjectionFact.make({
      id: "board",
      failure: BoardProjectionError.make({
        repository: alphaRepository,
        itemKey,
        message: "The stored item has no number.",
      }),
    }),
    RunFailureFact.make({
      id: "run-failure",
      repository: alphaRepository,
      runId,
      loop,
      failure: AgentFailureView.make({ message: "The agent stopped." }),
    }),
    PollFailureFact.make({
      id: "poll",
      failure: RepositoryPollFailure.make({
        repository: alphaRepository,
        errorTag: "GitHubApiError",
        message: "Authorize at https://github.com/orgs/acme/sso.",
      }),
    }),
    PreflightFindingFact.make({
      id: "preflight",
      finding: LabelPreflightFinding.make({
        repository: alphaRepository,
        label: GitHubLabelName.make("ready"),
        errorTag: "GitHubApiError",
        message: "Could not create label",
      }),
    }),
    ScheduleFailureFact.make({
      id: "schedule",
      failure: ScheduleAgentFailure.make({
        loop,
        agent: AgentName.make("developer"),
        message: "The agent didn't load.",
      }),
    }),
    ConfigFileFact.make({
      id: "config-file",
      kind: "loop",
      error: ConfigFileError.make({
        file: InstancePath.make("projects/alpha/loops/implement.md"),
        stage: "schema",
        expression: Option.none(),
        message: "Expected a trigger.",
        details: [],
      }),
    }),
    UnconfiguredWorkerFact.make({ id: "unconfigured", worker, attempts: 2, running: 0 }),
    UnconfirmedStopFact.make({
      id: "unconfirmed",
      repository: alphaRepository,
      runId,
      loop,
      attemptNumber: AttemptNumber.make(1),
      worker,
    }),
    UnresponsiveWorkerFact.make({
      id: "unresponsive",
      worker,
      lastAnsweredAt: since,
      attempts: [
        {
          attemptId: AttemptId.make("attempt-1"),
          attemptNumber: AttemptNumber.make(1),
          runId,
          repository: alphaRepository,
          loop,
        },
      ],
    }),
    WorkerPreflightFact.make({ id: "preflight-worker", worker, message: "Docker is missing." }),
    WorkerQuotaFact.make({ id: "quota", worker, message: "Server limit reached." }),
    WorkerGatewayFact.make({ id: "gateway", worker, message: "The gateway is older." }),
    WorkerPausedFact.make({ id: "paused", worker }),
    PoolLimitFact.make({
      id: "pool",
      pool: BillingPool.make("chatgptPlan"),
      label: "ChatGPT plan",
      login: Option.some(PoolLogin.make("operator@example.com")),
      window: "primary",
      usedPercent: 92,
      resetsAt: DateTime.makeUnsafe(since),
    }),
  ];
};

describe("needNotice", () => {
  it("every need kind has a title, a sentence and the severity of the table", () => {
    const needs = complete(everyKind());
    assert.deepStrictEqual(
      new Set(needs.map(({ _tag }) => _tag)),
      new Set(Object.keys(severities)),
      "the fixture has one need of each kind",
    );
    for (const need of needs) {
      assert.isNotEmpty(need.notice.title, need._tag);
      assert.isNotEmpty(need.notice.message, need._tag);
      assert.strictEqual(need.notice.severity, severities[need._tag], need._tag);
      assert.notMatch(need.notice.message, /\d{4}-\d{2}-\d{2}T/u, `${need._tag} holds no instant`);
    }
  });

  it("opens the fix of an access problem and the addresses of a poll failure", () => {
    const needs = complete(everyKind());
    const actions = (tag: NeedView["_tag"]) =>
      needs
        .filter((need) => need._tag === tag)
        .flatMap(({ notice }) => notice.actions.map(({ label, url }) => [label, url.href]));
    assert.deepStrictEqual(actions("PollFailureNeed"), [
      ["Open github.com", "https://github.com/orgs/acme/sso"],
    ]);
    assert.deepStrictEqual(actions("CycleBudgetNeed"), [
      ["Open item", "https://github.com/acme/alpha/issues/7"],
    ]);
    assert.deepStrictEqual(actions("GitHubAccessNeed"), [
      [
        "Open guide",
        "https://docs.usine.dev/guides/fix-github-access/#rejected-app-credentials",
      ],
    ]);
    assert.strictEqual(
      needs.find(({ _tag }) => _tag === "GitHubAccessNeed")?.notice.code,
      "code_host.app_credentials_rejected",
    );
  });
});
