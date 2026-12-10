import { BillingPool } from "@usine/core/agent/pool";
import { ProjectView } from "@usine/orchestrator/operator";
import { ProjectId } from "@usine/core/project";
import { boardOverview } from "~/lib/projects/fixture";
import { AttemptId, AttemptNumber, CapacityGroup } from "@usine/core/attempt";
import { LoopName } from "@usine/core/loop";
import { RepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import {
  GatewayCredentialHolder,
  SshDestination,
  WorkerCredentialHolder,
  WorkerName,
  WriterLogin,
} from "@usine/core/worker";
import { AgentName } from "@usine/core/agent";
import { GitHubAccount } from "@usine/github/account";
import {
  AppIdentity,
  AppInstallationSuspended,
  AppOwnedByOtherAccount,
} from "@usine/github/diagnosis";
import { AppSlug } from "@usine/github/github-app";
import {
  CheckRunsWithheldNeed,
  ConfigurationFailureView,
  GitHubAccessCheckFailedNeed,
  GitHubAccessNeed,
  GitHubTokenNeed,
  LabelChangeFailureView,
  MissingLabelsFailureView,
  PoolLimitNeed,
  ProviderCapacityNeed,
  QuestionFailureView,
  RunFailureNeed,
  SourceFailureNeed,
  UnconfiguredWorkerNeed,
  UnresponsiveWorkerNeed,
  UnconfirmedStopNeed,
} from "@usine/orchestrator/operator";
import { DateTime, Option, Schema } from "effect";
import { CheckRunName } from "@usine/core/check-run";
import { assert, describe, it } from "vitest";
import { needsYouByProject } from "~/lib/overview";
import { CiFixRun } from "@usine/engine/run-reader";
import { Harness, ModelId } from "@usine/core/agent/brain";
import { harnessPresentations } from "@usine/agents/harness";
import { fixRunStatus, labelChangeFailureStatus, needCopy } from "~/lib/needs-you/strings";
import { GitHubLabelName } from "@usine/core/label";
import { PluginName, SourceFailure } from "@usine/core/plugin";

/** Returns a harness's label from the catalog, as the capabilities serve it. */
const harnessLabel = (id: Harness): string =>
  harnessPresentations.find((harness) => harness.id === id)?.label ?? id;

describe("operator question copy in Needs attention", () => {
  it("names the asking Loop and shows the Agent's question", () => {
    const copy = needCopy(
      RunFailureNeed.make({
        id: "run-failure:asked",
        repository: RepositoryName.make("basaltbytes/usine"),
        runId: RunId.make("asked"),
        loop: LoopName.make("act-on-findings"),
        failure: QuestionFailureView.make({ question: "HTTP CONNECT or SOCKS for egress?" }),
      }),
      harnessLabel,
    );
    assert.strictEqual(copy.title, "Question from act-on-findings");
    assert.strictEqual(copy.detail, "HTTP CONNECT or SOCKS for egress?");
    assert.strictEqual(copy.runId, "asked");
  });
});

describe("missing CI labels copy in Needs attention", () => {
  it("names the loop and shows which labels to apply by hand", () => {
    const message = "CI passed on head abc, but loop start-dev wasn't configured.";
    const copy = needCopy(
      RunFailureNeed.make({
        id: "run-failure:unlabeled",
        repository: RepositoryName.make("basaltbytes/usine"),
        runId: RunId.make("unlabeled"),
        loop: LoopName.make("start-dev"),
        failure: MissingLabelsFailureView.make({ message }),
      }),
      harnessLabel,
    );
    assert.strictEqual(copy.title, "start-dev: labels not applied");
    assert.strictEqual(copy.detail, message);
  });
});

describe("Agent configuration copy in Needs attention", () => {
  it("names the Agent, the model its harness doesn't offer, and both fixes", () => {
    const copy = needCopy(
      RunFailureNeed.make({
        id: "run-failure:misconfigured",
        repository: RepositoryName.make("basaltbytes/usine"),
        runId: RunId.make("misconfigured"),
        loop: LoopName.make("act-on-findings"),
        failure: ConfigurationFailureView.make({
          agent: AgentName.make("developer"),
          harness: Harness.make("codex"),
          model: ModelId.make("gpt-6.2-astra"),
          message:
            'Codex CLI 0.164.0 has no model "gpt-6.2-astra". Offered models: gpt-6-astra, gpt-5.6-sol.',
        }),
      }),
      harnessLabel,
    );
    assert.strictEqual(copy.title, "act-on-findings: Codex refused agent developer");
    assert.strictEqual(
      copy.detail,
      'Agent developer (Codex · gpt-6.2-astra): Codex CLI 0.164.0 has no model "gpt-6.2-astra". Offered models: gpt-6-astra, gpt-5.6-sol. Edit agent developer and select Retry with current agent, or update Codex on the worker and select Retry. Until then, or until you mark it resolved, the loop opens no run for the item.',
    );
    assert.strictEqual(copy.runId, "misconfigured");
  });
});

describe("unconfigured Worker copy in Needs attention", () => {
  const need = (attempts: number) =>
    UnconfiguredWorkerNeed.make({
      id: "unconfigured-worker:local",
      worker: WorkerName.make("local"),
      attempts,
      running: 0,
    });

  it("names the Worker, counts its Attempts, and gives both ways out", () => {
    const copy = needCopy(need(114), harnessLabel);
    assert.strictEqual(copy.title, "Worker not configured");
    assert.include(copy.detail, "local is not in Instance > Workers");
    assert.include(copy.detail, "114 recorded attempts");
    assert.include(copy.detail, "Add the worker back");
    assert.include(copy.detail, "discard the leftovers");
    assert.include(needCopy(need(1), harnessLabel).detail, "1 recorded attempt on it");
  });
});

describe("unconfirmed stop copy in Needs attention", () => {
  it("names the Loop, the Attempt, and the Worker it still ends on, and links the Run", () => {
    const copy = needCopy(
      UnconfirmedStopNeed.make({
        id: "unconfirmed-stop:attempt",
        repository: RepositoryName.make("basaltbytes/usine"),
        runId: RunId.make("canceled"),
        loop: LoopName.make("develop"),
        attemptNumber: AttemptNumber.make(2),
        worker: WorkerName.make("local"),
      }),
      harnessLabel,
    );
    assert.deepStrictEqual(copy, {
      title: "develop: parent task not stopped",
      detail:
        "Attempt 2 still ending on local, using one slot. No new attempt on this item until it stops. Stop retried every few minutes",
      repository: RepositoryName.make("basaltbytes/usine"),
      runId: RunId.make("canceled"),
    });
  });
});

it("counts a worker alert once for each affected project", () => {
  const repositories = [
    RepositoryName.make("test/one"),
    RepositoryName.make("test/one"),
    RepositoryName.make("test/two"),
  ];
  const need = UnresponsiveWorkerNeed.make({
    id: "worker:remote",
    worker: WorkerName.make("remote"),
    lastAnsweredAt: "2026-10-28T14:35:00Z",
    attempts: repositories.map((repository, index) => ({
      repository,
      runId: RunId.make(`run-${index}`),
      loop: LoopName.make("implement"),
      attemptId: AttemptId.make(`attempt-${index}`),
      attemptNumber: AttemptNumber.make(1),
    })),
  });
  const projects = boardOverview().projects.map((project) =>
    ProjectView.make({
      ...project,
      id: ProjectId.make("combined"),
      repository: RepositoryName.make("test/one"),
      repositories: [RepositoryName.make("test/one"), RepositoryName.make("test/two")],
    }),
  );
  assert.deepStrictEqual([...needsYouByProject([need], projects)], [["combined", 1]]);
  assert.include(needCopy(need, harnessLabel).detail, "3 attempts are still running");
});

it("identifies an unrecorded pool login without assigning its warning to a project", () => {
  const need = PoolLimitNeed.make({
    id: "pool-limit:chatgptPlan:secondary",
    pool: BillingPool.make("chatgptPlan"),
    label: "ChatGPT plan",
    login: Option.none(),
    window: "secondary",
    usedPercent: 80,
    resetsAt: DateTime.makeUnsafe("2026-10-29T15:00:00Z"),
  });
  assert.include(needCopy(need, harnessLabel).detail, "Login unavailable");
  assert.deepStrictEqual([...needsYouByProject([need], [])], []);
});

it("words a failed run's CI fix link by the fix run's state", () => {
  const fix = (state: CiFixRun["state"]) =>
    fixRunStatus(CiFixRun.make({ runId: RunId.make("1a2b3c4d5e6f"), state }));
  assert.strictEqual(fix("AwaitingCi"), "fix run 1a2b3c4d continues the work");
  assert.strictEqual(fix("Succeeded"), "fix run 1a2b3c4d finished the work");
  assert.strictEqual(fix("HandedOff"), "fix run 1a2b3c4d handed the work to another fix run");
  assert.strictEqual(fix("Failed"), "fix run 1a2b3c4d failed too");
});

it("shows a capacity group at capacity once, with its next try and waiting runs, outside any project", () => {
  const group = CapacityGroup.make({
    harness: Harness.make("claude"),
    model: ModelId.make("claude-sonnet-4-6"),
    holder: WorkerCredentialHolder.make({ worker: WorkerName.make("local") }),
  });
  const need = ProviderCapacityNeed.make({
    id: "provider-capacity:local",
    group,
    message: "This request would exceed your account's rate limit.",
    since: "2026-11-13T23:44:00.000Z",
    nextTryAt: "2026-11-14T00:44:00.000Z",
    waitingRuns: 4,
  });
  const copy = needCopy(need, harnessLabel);
  assert.include(copy.title, "Claude Code claude-sonnet-4-6 on local: at capacity since");
  assert.include(copy.detail, "4 runs wait without failing");
  assert.include(copy.detail, "exceed your account's rate limit");
  assert.deepStrictEqual([...needsYouByProject([need], [])], []);
  const shared = needCopy(
    ProviderCapacityNeed.make({
      ...need,
      group: CapacityGroup.make({
        ...group,
        holder: GatewayCredentialHolder.make({ destination: SshDestination.make("usine@gateway") }),
      }),
    }),
    harnessLabel,
  );
  assert.include(
    shared.title,
    "Claude Code claude-sonnet-4-6 through gateway usine@gateway: at capacity since",
  );
});

describe("refused loop label changes in Needs attention", () => {
  it("names the labels, the moment, and GitHub's reason", () => {
    assert.strictEqual(
      labelChangeFailureStatus(
        LabelChangeFailureView.make({
          moment: "question",
          added: [GitHubLabelName.make("ready-for-agent")],
          removed: [GitHubLabelName.make("agent-in-progress")],
          message: "Label does not exist",
        }),
      ),
      "usine couldn't remove agent-in-progress and add ready-for-agent after the question: Label does not exist",
    );
  });
});

describe("GitHub access copy in Needs attention", () => {
  const odoo = RepositoryName.make("Humans-Connexion/OSports_Odoo");
  const app = AppIdentity.make({
    slug: AppSlug.make("usine-andril"),
    owner: GitHubAccount.make({ login: "andril-huco", type: "User" }),
    settingsUrl: "https://github.com/settings/apps/usine-andril",
    installUrl: "https://github.com/apps/usine-andril/installations/new",
  });
  const need = GitHubAccessNeed.make({
    id: "github-access:app-owner:humans-connexion",
    problem: AppOwnedByOtherAccount.make({
      app,
      account: GitHubAccount.make({ login: "Humans-Connexion", type: "Organization" }),
      repositories: [odoo],
    }),
  });

  it("names the problem and its fix, with no repository on the row", () => {
    assert.deepStrictEqual(needCopy(need, harnessLabel), {
      title: "GitHub App can't be installed on Humans-Connexion",
      detail:
        "andril-huco owns the App, and Humans-Connexion owns Humans-Connexion/OSports_Odoo. GitHub installs a private App only on the account that owns it. Transfer the App to Humans-Connexion under Advanced in the App settings, then ask an owner of Humans-Connexion to install it. To create another App under Humans-Connexion instead, stop usine and run usine replace-github-app.",
      repository: null,
      runId: null,
    });
  });

  it("counts the entry for the project of each repository that the problem names", () => {
    const projects = boardOverview().projects.map((project) =>
      ProjectView.make({
        ...project,
        id: ProjectId.make("osports"),
        repository: odoo,
        repositories: [odoo],
      }),
    );
    assert.deepStrictEqual([...needsYouByProject([need], projects)], [["osports", 1]]);
  });

  it("counts a problem that stops every request for every project", () => {
    const [template] = boardOverview().projects;
    if (template === undefined) throw new Error("Missing project fixture");
    const projects = ["one", "two"].map((name) =>
      ProjectView.make({
        ...template,
        id: ProjectId.make(name),
        repository: RepositoryName.make(`test/${name}`),
        repositories: [RepositoryName.make(`test/${name}`)],
      }),
    );
    const suspended = GitHubAccessNeed.make({
      id: "github-access:suspended:andril-huco",
      problem: AppInstallationSuspended.make({
        app,
        account: GitHubAccount.make({ login: "andril-huco", type: "User" }),
        settingsUrl: "https://github.com/settings/installations/9",
        suspendedBy: Option.none(),
        suspendedAt: DateTime.makeUnsafe("2026-12-06T16:00:00Z"),
      }),
    });
    assert.deepStrictEqual(
      [...needsYouByProject([suspended], projects)],
      [
        ["one", 1],
        ["two", 1],
      ],
    );
  });

  it("shows one GitHub token entry with the token's problem, counted for every project", () => {
    const message =
      "gh isn't signed in to github.com. Run gh auth login as the user that runs usine.";
    const need = GitHubTokenNeed.make({
      id: "github-token",
      message,
      since: "2026-12-07T10:00:00.000Z",
    });
    assert.deepStrictEqual(needCopy(need, harnessLabel), {
      title: "GitHub token unavailable",
      detail: message,
      repository: null,
      runId: null,
    });
    const [template] = boardOverview().projects;
    if (template === undefined) throw new Error("Missing project fixture");
    const projects = ["one", "two"].map((name) =>
      ProjectView.make({
        ...template,
        id: ProjectId.make(name),
        repository: RepositoryName.make(`test/${name}`),
        repositories: [RepositoryName.make(`test/${name}`)],
      }),
    );
    assert.deepStrictEqual(
      [...needsYouByProject([need], projects)],
      [
        ["one", 1],
        ["two", 1],
      ],
    );
  });

  it("says why a loop's check run isn't posted, for the App and for a personal identity", () => {
    const need = (reason: "withheld" | "personal-identity", login: string) =>
      CheckRunsWithheldNeed.make({
        id: "check-runs-withheld:widgets/walkthrough",
        loop: LoopName.make("widgets/walkthrough"),
        check: CheckRunName.make("usine/walkthrough"),
        reason,
        login: Schema.decodeSync(WriterLogin)(login),
      });
    const app = needCopy(need("withheld", "usine-acme[bot]"), harnessLabel);
    assert.strictEqual(app.title, "Loop widgets/walkthrough can't post its check run");
    assert.include(app.detail, "The GitHub App installation withholds checks: write");
    const personal = needCopy(need("personal-identity", "octocat"), harnessLabel);
    assert.deepStrictEqual(personal, {
      title: "Loop widgets/walkthrough can't post its check run",
      detail:
        "GitHub lets only GitHub Apps create check runs, so usine posts no usine/walkthrough check run while it acts as octocat. Runs of this loop still succeed.",
      repository: null,
      runId: null,
    });
  });

  it("says that the checks fail, since when, and why", () => {
    const copy = needCopy(
      GitHubAccessCheckFailedNeed.make({
        id: "github-access-check",
        errorTag: "GitHubApiError",
        message: "list-installations: GitHub returned HTTP status 502.",
        since: "2026-12-07T10:00:00.000Z",
        failures: 3,
      }),
      harnessLabel,
    );
    assert.strictEqual(copy.title, "GitHub access checks failing");
    assert.include(copy.detail, "The last 3 checks of the GitHub App's access failed");
    assert.include(copy.detail, "list-installations: GitHub returned HTTP status 502. usine");
    assert.strictEqual(copy.repository, null);
  });
});

describe("source failure copy in Needs attention", () => {
  it("shows the title the server built and the sentence as plain text on the row", () => {
    const need = SourceFailureNeed.make({
      id: "source-failure:usine:evaluation:plan:github:acme/app:28",
      source: PluginName.make("usine"),
      failure: SourceFailure.make({
        key: "evaluation:plan:github:acme/app:28",
        code: "usine.loop_evaluation_failed",
        data: {},
        severity: "error",
        title: "Loop evaluation failed",
        message: 'Loop "plan": if: failed on issue \\#28: No such key: **title\\_text**',
        repository: Option.some(RepositoryName.make("acme/app")),
        loop: Option.some(LoopName.make("plan")),
        repairs: [],
        cause: Option.none(),
      }),
    });
    assert.deepStrictEqual(needCopy(need, harnessLabel), {
      title: "Loop evaluation failed",
      detail: 'Loop "plan": if: failed on issue #28: No such key: title_text',
      repository: RepositoryName.make("acme/app"),
      runId: null,
    });
  });
});
