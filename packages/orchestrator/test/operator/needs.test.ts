import { EffectExpansionFailureFact, EffectFailureFact } from "../../src/operator/needs/fact.ts";
import { EffectFailureView } from "@usine/api/needs";
import { EffectName } from "@usine/core/effect";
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
import { ChildTarget } from "@usine/core/attempt/channel";
import { BackgroundWork, AgentSessionId, PoolLogin } from "@usine/core/agent/session";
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
import { ApprovalDecision, ApprovalLabel } from "@usine/core/run/approval";
import { ItemKey } from "@usine/core/item";
import { GitHubLabelName } from "@usine/core/label";
import { LoopName, OutcomeName } from "@usine/core/loop";
import { type MessageEntry, MessageCode, renderMessageResult } from "@usine/core/message";
import { catalog } from "@usine/api/messages";
import { allowed, type Can } from "@usine/core/can";
import { assertCatalogReason, permissionRequestFact } from "../support/can.ts";
import { OperationName, PluginName, SourceFailure } from "@usine/core/plugin";
import { ProjectId } from "@usine/core/project";
import { RepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { ReleaseVersion, UpgradeWait } from "@usine/core/upgrade";
import { BotLogin, WorkerCredentialHolder, WorkerName } from "@usine/core/worker";
import { UsineConfig } from "@usine/config/factory";
import { LoadedInstance } from "@usine/config/instance";
import { BoardProjectionError, BoardView } from "@usine/api/board";
import type { KnownNeedView, NeedView } from "@usine/api/needs";
import { ProjectView, ReadyOverview } from "@usine/api/overview";
import { AgentFailureView, ConfigurationFailureView, QuestionFailureView } from "@usine/api/run";
import { CiFixRun } from "@usine/core/run";
import { LabelChangeFailureView, OutcomePickView } from "@usine/api/needs";
import { DateTime, Effect, Option, Result, Schema } from "effect";
import { AppId } from "@usine/github/github-app";
import { AppCredentialsRejected, AppRepositoryNotSelected } from "@usine/github/diagnosis";
import { GitHubAccount } from "@usine/github/account";
import { filterOverview } from "../../src/operator/access.ts";
import { partitionNeeds, projectAttention } from "../../src/operator/attention.ts";
import { personalOverview, type Viewer } from "../../src/operator/can.ts";
import { accessCheckNeeds, accessNeeds } from "../../src/operator/github-access/projection.ts";
import {
  ApprovalFact,
  BackgroundWaitFact,
  BoardProjectionFact,
  CheckRunsWithheldFact,
  ConfigFileFact,
  CycleBudgetFact,
  GitHubTokenFact,
  type NeedFact,
  PoolLimitFact,
  ProviderCapacityFact,
  RunFailureFact,
  SourceFailureFact,
  UnconfiguredWorkerFact,
  UnconfirmedStopFact,
  UnresponsiveWorkerFact,
  UpgradeDrainFact,
  WorkerGatewayFact,
  WorkerPausedFact,
  WorkerPreflightFact,
  WorkerQuotaFact,
} from "../../src/operator/needs/fact.ts";
import { needNotice } from "../../src/operator/needs/notice.ts";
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
    labels: [],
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
    accessReport([AppCredentialsRejected.make({ appId: AppId.make(42), status: 401, reason: "" })]),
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

/** An instance with the two projects, for the reads that a member's permissions filter. */
const accessInstance = Schema.decodeEffect(UsineConfig)({
  version: 2,
  repos: [{ name: alphaRepository }, { name: betaRepository }],
  projects: [
    { id: "alpha", name: "Alpha", repositories: [alphaRepository] },
    { id: "beta", name: "Beta", repositories: [betaRepository] },
  ],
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
        const instance = yield* accessInstance;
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
  EffectExpansionFailureNeed: "error",
  EffectFailureNeed: "error",
  UnconfirmedStopNeed: "error",
  GitHubAccessNeed: "error",
  GitHubTokenNeed: "error",
  ConfigFileNeed: "error",
  UnconfiguredWorkerNeed: "error",
  WorkerPreflightNeed: "error",
  WorkerGatewayNeed: "error",
  UnresponsiveWorkerNeed: "error",
  BoardProjectionNeed: "error",
  // A source failure's severity is the one its reporter set; the fixture's failure is an error.
  SourceFailureNeed: "error",
  GitHubAccessCheckFailedNeed: "warning",
  CheckRunsWithheldNeed: "warning",
  WorkerQuotaNeed: "warning",
  WorkerPausedNeed: "warning",
  PoolLimitNeed: "warning",
  ProviderCapacityNeed: "warning",
  PermissionRequestNeed: "warning",
  UpgradeDrainNeed: "warning",
  BackgroundWaitNeed: "warning",
  ApprovalNeed: "information",
  CycleBudgetNeed: "information",
} satisfies Record<KnownNeedView["_tag"], NoticeSeverity>;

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
    permissionRequestFact,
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
            refunded: CycleCount.make(2),
          }),
        ],
      }),
      itemLabel: "acme/alpha#7",
      itemUrl: "https://github.com/acme/alpha/issues/7",
    }),
    BackgroundWaitFact.make({
      id: "background",
      repository: alphaRepository,
      runId,
      loop,
      itemKey,
      attemptId: AttemptId.make("attempt-1"),
      sessionId: AgentSessionId.make("child"),
      target: ChildTarget.make({ sessionId: AgentSessionId.make("child") }),
      since: DateTime.makeUnsafe(since),
      work: [BackgroundWork.make({ id: "lint", kind: "command", description: "Run lint" })],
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
    EffectExpansionFailureFact.make({
      id: "effect-moment:12",
      repository: alphaRepository,
      runId,
      attemptId: AttemptId.make("attempt-1"),
      loop,
      moment: "succeeded",
      message: "Template engine failed",
    }),
    EffectFailureFact.make({
      id: "effect",
      repository: alphaRepository,
      runId,
      loop,
      applicationId: 17,
      state: "failed",
      retryable: true,
      failure: EffectFailureView.make({
        effect: EffectName.make("webhook.post"),
        moment: "canceled",
        outcome: null,
        message: "The endpoint returned 500.",
      }),
    }),
    RunFailureFact.make({
      id: "run-failure",
      repository: alphaRepository,
      runId,
      loop,
      failure: AgentFailureView.make({ message: "The agent stopped." }),
    }),
    SourceFailureFact.make({
      id: "source-failure:github:poll:acme/alpha",
      source: PluginName.make("github"),
      failure: SourceFailure.make({
        key: "poll:acme/alpha",
        code: "github.poll_failed",
        data: {
          repository: alphaRepository,
          message: "Authorize at https://github.com/orgs/acme/sso.",
        },
        severity: "error",
        title: "Polling acme/alpha failed",
        message:
          "GitHub refused the poll of acme/alpha: Authorize at https\\://github.com/orgs/acme/sso.",
        repository: Option.some(alphaRepository),
        loop: Option.none(),
        repairs: [
          {
            _tag: "Open",
            label: "Open github.com",
            url: new URL("https://github.com/orgs/acme/sso"),
          },
          { _tag: "Operation", operation: OperationName.make("github.recheck"), parameters: {} },
        ],
        cause: Option.none(),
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

  it("builds each title and sentence from the catalog entry of its code and its data", () => {
    for (const need of complete(everyKind())) {
      if (need._tag === "SourceFailureNeed") continue;
      const { code, data, title, message } = need.notice;
      assert.isTrue(Object.hasOwn(catalog, code), `${need._tag}: ${code} is in the core's catalog`);
      // SAFETY: the assertion above checks that the code is in the catalog, and the test renders the
      // entry with the data that the notice carries, whatever its type.
      const entry = catalog[code as keyof typeof catalog] as MessageEntry;
      const rendered = renderMessageResult(entry, data);
      assert.isTrue(Result.isSuccess(rendered), code);
      if (Result.isSuccess(rendered)) {
        assert.strictEqual(message, rendered.success.message, code);
        assert.strictEqual(title, Option.getOrUndefined(rendered.success.title), code);
      }
    }
  });

  // The sentence asked to fix a correct file, and to reload with a command that doesn't exist.
  it("shows only the file and its problem for a file that isn't loaded", () => {
    const file = complete(everyKind()).find((need) => need._tag === "ConfigFileNeed");
    assert.strictEqual(
      file?.notice.message,
      "projects/alpha/loops/implement.md: Expected a trigger.",
    );
  });

  it("shows charged and refunded runs separately for each loop in a budget notice", () => {
    const budget = complete(everyKind()).find((need) => need._tag === "CycleBudgetNeed");
    assert.include(budget?.notice.message ?? "", `${loop}: 3 charged, 2 refunded`);
  });

  // The sidebar, the Overview, and the desktop app show this sentence as what asks for the approval.
  it("says what asks for an approval", () => {
    const message = (decision: Partial<ApprovalDecision> | null) =>
      complete([
        ApprovalFact.make({
          id: "approval",
          repository: alphaRepository,
          runId,
          loop,
          item: null,
          approvalDecision:
            decision === null
              ? null
              : ApprovalDecision.make({
                  required: true,
                  basis: "condition",
                  condition: "true",
                  error: null,
                  askLabel: null,
                  labels: [
                    ApprovalLabel.make({
                      label: "ready",
                      actor: "usine-supervisor",
                      actorType: "Bot",
                    }),
                    ApprovalLabel.make({ label: "urgent", actor: null, actorType: null }),
                  ],
                  ...decision,
                }),
        }),
      ])[0]?.notice.message;
    assert.strictEqual(message({ askLabel: "ready" }), "ready added by usine-supervisor");
    assert.strictEqual(message({ askLabel: "urgent" }), "urgent added by an unknown account");
    assert.strictEqual(message({}), "Condition met");
    assert.strictEqual(message({ basis: "loop" }), "Always asks");
    assert.strictEqual(
      message({ basis: "identity", askLabel: "ready" }),
      "Personal GitHub identity",
    );
    assert.strictEqual(
      message({ basis: "condition-error", askLabel: "ready", error: "no such key" }),
      "Condition can't be evaluated",
    );
    assert.strictEqual(message(null), "Open the run for the task text");
  });

  it("refuses an action with the reason that the catalog renders from its code and data", () => {
    const busy = UnconfiguredWorkerFact.make({ id: "busy", worker, attempts: 2, running: 1 });
    const given = new Set(
      complete([...everyKind(), busy]).flatMap((need) =>
        Object.values(need.can).map(assertCatalogReason),
      ),
    );
    for (const code of ["usine.worker_attempts_running", "usine.need_not_dismissed"])
      assert.isTrue(given.has(code), `a need's action is refused with ${code}`);
    assert.isTrue(
      given.has("run.ci_not_unfinished") || given.has("run.no_outcome_to_pick"),
      "a run failure's action that its kind doesn't offer is refused",
    );
  });

  it("refuses to dismiss a supervisor permission request, and lets a failed run be dismissed", () => {
    const needs = complete(everyKind());
    const dismissal = (tag: KnownNeedView["_tag"]) =>
      needs.find((need) => need._tag === tag)?.can.dismissNeed;
    const request = dismissal("PermissionRequestNeed");
    assert(request?.allowed === false);
    assert.strictEqual(request.reason.message, "Answer the request to remove it.");
    assert.deepStrictEqual(dismissal("RunFailureNeed"), allowed);
  });

  it("opens the fix of an access problem and the repairs of a source failure that open an address, after the buttons of the core's operations", () => {
    const needs = complete(everyKind());
    const actions = (tag: KnownNeedView["_tag"]) =>
      needs
        .filter((need) => need._tag === tag)
        .flatMap(({ notice }) =>
          notice.actions.map((action) => [
            action.label,
            action._tag === "Open" ? action.url.href : action.operation,
          ]),
        );
    assert.deepStrictEqual(actions("SourceFailureNeed"), [
      ["Open github.com", "https://github.com/orgs/acme/sso"],
    ]);
    assert.deepStrictEqual(actions("CycleBudgetNeed"), [
      ["Reset cycle budget", "usine.reset_cycle_budget"],
      ["Open item", "https://github.com/acme/alpha/issues/7"],
    ]);
    assert.deepStrictEqual(actions("GitHubAccessNeed"), [
      ["Check GitHub access again", "usine.check_github_access"],
      ["Open guide", "https://docs.usine.dev/guides/fix-github-access/#rejected-app-credentials"],
    ]);
    assert.strictEqual(
      needs.find(({ _tag }) => _tag === "GitHubAccessNeed")?.notice.code,
      "code_host.app_credentials_rejected",
    );
  });
});

describe("the buttons of the core's operations", () => {
  it("gives each need kind of the table its operations, with identifiers as parameters", () => {
    const attemptId = AttemptId.make("attempt-2");
    const needs = complete([
      ...everyKind(),
      RunFailureFact.make({
        id: "outcome-pick",
        repository: alphaRepository,
        runId,
        loop,
        failure: AgentFailureView.make({ message: "The report named no outcome." }),
        unfinishedCiAttemptId: attemptId,
        outcomePick: OutcomePickView.make({
          attemptId,
          outcomes: [OutcomeName.make("merged"), OutcomeName.make("closed")],
        }),
      }),
    ]);
    /** A button as the test compares it. */
    interface Button {
      readonly need: string;
      readonly label: string;
      readonly operation: string;
      readonly parameters: Schema.JsonObject;
      readonly repository: string | null;
      readonly confirm: boolean;
      readonly can: Can;
    }
    const buttons = needs.flatMap((need) =>
      need.notice.actions.flatMap((action): ReadonlyArray<Button> =>
        action._tag === "Operation"
          ? [
              {
                need: need._tag,
                label: action.label,
                operation: action.operation,
                parameters: action.parameters,
                repository: Option.getOrNull(action.repository),
                confirm: action.confirm,
                can: action.can,
              },
            ]
          : [],
      ),
    );
    const button = (
      need: KnownNeedView["_tag"],
      label: string,
      operation: string,
      parameters: Schema.JsonObject,
      confirm = false,
    ): Button => ({
      need,
      label,
      operation,
      parameters,
      repository: null,
      confirm,
      can: allowed,
    });
    const check = "Check GitHub access again";
    assert.deepStrictEqual(buttons, [
      button("GitHubAccessNeed", check, "usine.check_github_access", {}),
      button("GitHubAccessCheckFailedNeed", check, "usine.check_github_access", {}),
      button("CycleBudgetNeed", "Reset cycle budget", "usine.reset_cycle_budget", {
        askId: "ask",
      }),
      button("ApprovalNeed", "Approve", "usine.approve", { runId }),
      button("EffectFailureNeed", "Send again", "usine.retry_effect", { runId, applicationId: 17 }),
      button("RunFailureNeed", "Retry", "usine.retry", { runId }),
      button(
        "UnconfiguredWorkerNeed",
        "Discard leftovers",
        "usine.discard_leftovers",
        { worker },
        true,
      ),
      button("RunFailureNeed", "Apply CI labels", "usine.apply_ci_labels", { runId, attemptId }),
      button("RunFailureNeed", "Pick merged", "usine.pick_outcome", {
        runId,
        attemptId,
        outcome: "merged",
      }),
      button("RunFailureNeed", "Pick closed", "usine.pick_outcome", {
        runId,
        attemptId,
        outcome: "closed",
      }),
      button("RunFailureNeed", "Retry", "usine.retry", { runId }),
    ]);
  });

  // Catches a Retry that follows another entry than the member's own on `operator.retry`, such as
  // `operator.resolveFailure`, and one that ignores their entry of the operations route.
  it.effect("offers Retry on a failed run by the reader's own entries of retry and the route", () =>
    Effect.gen(function* () {
      const needsYou = complete([
        RunFailureFact.make({
          id: "run-failure",
          repository: alphaRepository,
          runId,
          loop,
          failure: AgentFailureView.make({ message: "The agent stopped." }),
        }),
      ]);
      const instance = yield* accessInstance;
      const operations = ({
        role = "operator",
        on = alpha,
        member = true,
        refuses,
      }: {
        readonly role?: "operator" | "viewer";
        readonly on?: ProjectId;
        readonly member?: boolean;
        readonly refuses?: string;
      }) => {
        const { permissions } = RoleBinding.make({
          name: `${on}-${role}`,
          member: GitHubUserId.make(7),
          role,
          scope: ProjectScope.make({ project: on }),
        });
        const reader: Viewer = {
          grants: permissions,
          member,
          admits: (operation) => operation !== refuses,
          lists: () => true,
          instance,
          pluginOperations: new Map(),
        };
        const overview = ReadyOverview.make({ projects, loops: [], needsYou, webPages: "all" });
        return personalOverview(reader, overview).needsYou.flatMap(({ notice }) =>
          notice.actions.flatMap((action) =>
            action._tag === "Operation" ? [[action.operation, action.can.allowed]] : [],
          ),
        );
      };
      const enabled = [["usine.retry", true]];
      const disabled = [["usine.retry", false]];
      assert.deepStrictEqual(operations({}), enabled);
      assert.deepStrictEqual(operations({ refuses: "operator.resolveFailure" }), enabled);
      assert.deepStrictEqual(operations({ refuses: "operations.callOperation" }), disabled);
      assert.deepStrictEqual(operations({ member: false }), disabled);
      assert.deepStrictEqual(operations({ role: "viewer" }), []);
      assert.deepStrictEqual(operations({ on: beta }), []);
      assert.deepStrictEqual(operations({ refuses: "operator.retry" }), []);
    }),
  );

  it("offers no GitHub access check for an unavailable GitHub token, which exists only without an App", () => {
    const [need] = complete([token]);
    assert.strictEqual(need?._tag, "GitHubTokenNeed");
    assert.deepStrictEqual(
      need?.notice.actions.flatMap((action) => (action._tag === "Operation" ? [action] : [])),
      [],
    );
  });

  it("refuses the button that the need's state refuses, with the same reason", () => {
    const [need] = complete([
      UnconfiguredWorkerFact.make({ id: "busy", worker, attempts: 2, running: 1 }),
    ]);
    assert(need?._tag === "UnconfiguredWorkerNeed");
    const [discard] = need.notice.actions;
    assert(discard?._tag === "Operation");
    assert.deepStrictEqual(discard.can, need.can.discardLeftovers);
    assert.isFalse(discard.can.allowed);
  });
});

describe("the notice of a source failure", () => {
  it("carries the code, data, severity, title, and Markdown sentence that the source built, and its project", () => {
    const failure = SourceFailure.make({
      key: "evaluation:plan:github:acme/alpha:28",
      code: "usine.loop_evaluation_failed",
      data: { loop: "plan", item: 28 },
      severity: "warning",
      title: "Loop evaluation failed",
      message: 'Loop "plan": if: failed on issue \\#28: No such key: **title\\_text**',
      repository: Option.some(alphaRepository),
      loop: Option.some(LoopName.make("plan")),
      repairs: [],
      cause: Option.none(),
    });
    const [need] = complete([
      SourceFailureFact.make({
        id: "source-failure:usine:evaluation:plan:github:acme/alpha:28",
        source: PluginName.make("usine"),
        failure,
      }),
    ]);
    assert.deepStrictEqual(
      need === undefined
        ? undefined
        : {
            code: need.notice.code,
            data: need.notice.data,
            severity: need.notice.severity,
            title: need.notice.title,
            message: need.notice.message,
            actions: need.notice.actions,
          },
      {
        code: MessageCode.make(failure.code),
        data: failure.data,
        severity: "warning",
        title: "Loop evaluation failed",
        message: failure.message,
        actions: [],
      },
    );
    assert.deepStrictEqual(need?.projects, [alpha]);
  });

  it("offers a repair that runs on a repository only for a failure that names one", () => {
    const loaded = (name: string, scope: "instance" | "repository") => {
      const operation = OperationName.make(name);
      return [
        operation,
        {
          plugin: PluginName.make("tool"),
          label: `Label of ${name}`,
          descriptor: {
            name: operation,
            label: MessageCode.make(`${name}_label`),
            parameters: Schema.Struct({}),
            permission: "operate" as const,
            scope,
            confirm: false,
          },
        },
      ] as const;
    };
    const operations = new Map([
      loaded("tool.recheck_repository", "repository"),
      loaded("tool.recheck_instance", "instance"),
    ]);
    const buttons = (repository: Option.Option<RepositoryName>) =>
      needNotice(
        SourceFailureFact.make({
          id: "source-failure:tool:poll",
          source: PluginName.make("tool"),
          failure: SourceFailure.make({
            key: "poll",
            code: "tool.unreachable",
            data: {},
            severity: "error",
            title: "The tool is unreachable",
            message: "usine couldn't reach the tool.",
            repository,
            loop: Option.none(),
            repairs: [...operations.keys()].map((operation) => ({
              _tag: "Operation" as const,
              operation,
              parameters: {},
            })),
            cause: Option.none(),
          }),
        }),
        operations,
      ).actions.map((action) =>
        action._tag === "Operation"
          ? [action.operation, Option.getOrNull(action.repository)]
          : [action.label, null],
      );
    assert.deepStrictEqual(buttons(Option.none()), [["tool.recheck_instance", null]]);
    assert.deepStrictEqual(buttons(Option.some(alphaRepository)), [
      ["tool.recheck_repository", alphaRepository],
      ["tool.recheck_instance", null],
    ]);
  });

  it("lists no project for a failure that names no repository", () => {
    const [need] = complete([
      SourceFailureFact.make({
        id: "source-failure:schedule:cron:alpha/nightly",
        source: PluginName.make("schedule"),
        failure: SourceFailure.make({
          key: "cron:alpha/nightly",
          code: "schedule.cron_failed",
          data: {},
          severity: "error",
          title: "Schedule not computed",
          message: "The cron expression has no next run.",
          repository: Option.none(),
          loop: Option.some(LoopName.make("alpha/nightly")),
          repairs: [],
          cause: Option.none(),
        }),
      }),
    ]);
    assert.deepStrictEqual(need?.projects, []);
  });
});

describe("the notice of a failed run", () => {
  const failed = (fields: Partial<RunFailureFact>) =>
    complete([
      RunFailureFact.make({
        id: "run-failure",
        repository: alphaRepository,
        runId,
        loop: LoopName.make("act-on-findings"),
        failure: AgentFailureView.make({ message: "The agent stopped" }),
        ...fields,
      }),
    ])[0]?.notice;

  it("names the asking loop and shows the agent's question as it is", () => {
    const notice = failed({
      failure: QuestionFailureView.make({ question: "HTTP CONNECT or SOCKS for egress?" }),
    });
    assert.strictEqual(notice?.title, "Question from act-on-findings");
    assert.strictEqual(notice?.message, "HTTP CONNECT or SOCKS for egress?");
    assert.strictEqual(notice?.code, "run.question");
  });

  it("names the agent, the harness by its label, and both fixes", () => {
    const notice = failed({
      failure: ConfigurationFailureView.make({
        agent: AgentName.make("developer"),
        harness: Harness.make("codex"),
        model: ModelId.make("gpt-6.2-astra"),
        message: 'Codex CLI 0.164.0 has no model "gpt-6.2-astra".',
      }),
    });
    assert.strictEqual(notice?.title, "act-on-findings: Codex refused agent developer");
    assert.strictEqual(
      notice?.message,
      'Agent developer (Codex · gpt-6.2-astra): Codex CLI 0.164.0 has no model "gpt-6.2-astra". Edit agent developer and select Retry with current agent, or update Codex on the worker and select Retry. Until then, or until you mark it resolved, the loop opens no run for the item.',
    );
  });

  it("names the CI fix run that took the work and the label change that GitHub refused", () => {
    const notice = failed({
      fixRun: CiFixRun.make({ runId: RunId.make("1a2b3c4d5e6f"), state: "HandedOff" }),
      labelChangeFailure: LabelChangeFailureView.make({
        moment: "question",
        added: [GitHubLabelName.make("ready-for-agent")],
        removed: [GitHubLabelName.make("agent-in-progress")],
        message: "Label does not exist",
      }),
    });
    assert.strictEqual(
      notice?.message,
      "Fix run 1a2b3c4d handed the work to another fix run. usine couldn't remove agent-in-progress and add ready-for-agent after the question: Label does not exist. The agent stopped.",
    );
  });
});
