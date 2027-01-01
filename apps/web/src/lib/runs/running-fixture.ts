import { type BrainView, brainView } from "@usine/api/brain";
import { BoardItemLink } from "@usine/api/board";
import { DeskView, RunningAttemptView, ToolCallView } from "@usine/api/desk";
import {
  ApprovalNeed,
  BackgroundWaitNeed,
  CycleBudgetNeed,
  type NeedView,
  RunFailureNeed,
} from "@usine/api/needs";
import { NavigationProjectView, ReadyNavigationView, TaskIdentityView } from "@usine/api/overview";
import {
  AgentFailureView,
  AttemptSummaryView,
  FailedAttemptView,
  type FailureView,
  LocalWorkerAccess,
  QuestionFailureView,
  RunSummaryView,
} from "@usine/api/run";
import { AgentName } from "@usine/core/agent";
import { BrainSpec, Effort, Harness, ModelId } from "@usine/core/agent/brain";
import { AgentSessionId, BackgroundWork } from "@usine/core/agent/session";
import { AttemptId, AttemptNumber, OutOfMemoryKills } from "@usine/core/attempt";
import { ParentTarget } from "@usine/core/attempt/channel";
import {
  CycleBudgetAsk,
  CycleBudgetAskId,
  CycleCount,
  CycleLimit,
  LoopCycleCount,
} from "@usine/core/cycle-budget";
import { ItemKey, PullRequestNumber } from "@usine/core/item";
import { LoopName } from "@usine/core/loop";
import { ProjectId } from "@usine/core/project";
import { RepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { ApprovalDecision, ApprovalLabel } from "@usine/core/run/approval";
import { ContainerMemoryMib, WorkerName } from "@usine/core/worker";
import { DateTime, type Schema } from "effect";
import { completion } from "~/lib/needs-you/fixture";
import { runCan } from "~/lib/testing/run-can";
import { runState } from "~/lib/testing/run-state";

const brainOf = (harness: string, model: string, effort: string) =>
  brainView(
    BrainSpec.make({
      harness: Harness.make(harness),
      model: ModelId.make(model),
      options: { effort: Effort.make(effort) },
    }),
  );
const opus = brainOf("claude", "claude-opus-5-6", "high");
const sonnet = brainOf("claude", "claude-sonnet-5-6", "medium");
const sol = brainOf("codex", "gpt-5.6-sol", "high");

const usine = RepositoryName.make("basaltbytes/usine");
const website = RepositoryName.make("basaltbytes/website");
const worker = WorkerName.make("boat-pool");

const item = (
  repository: RepositoryName,
  number: number,
  title: string,
  kind: "issue" | "pr" = "issue",
) =>
  BoardItemLink.make({
    itemKey: ItemKey.make(`github:${repository}:${number}`),
    kind,
    number: PullRequestNumber.make(number),
    title,
    url: `https://github.com/${repository}/${kind === "pr" ? "pull" : "issues"}/${number}`,
    state: kind === "pr" ? "pr-open" : "issue-open",
  });

/**
 * Returns navigation, the entries that need the operator, and the desk of an instance with work of
 * every kind that the sidebar lists, in two projects.
 */
export const runningFixture = (now: number = Date.now()) => {
  const ago = (minutes: number) => new Date(now - minutes * 60_000 - 8_000).toISOString();
  const run = (
    id: string,
    loop: string,
    on: BoardItemLink | null,
    brain: BrainView,
    started: number | null,
    failure: FailureView | null = null,
    repository: RepositoryName = usine,
  ) =>
    RunSummaryView.make({
      id: RunId.make(id),
      itemKey: on?.itemKey ?? ItemKey.make(`schedule:${id}`),
      loop: LoopName.make(loop),
      repository,
      agent: AgentName.make("developer"),
      agentBrain: brain,
      state: runState(started === null ? "Waiting" : failure === null ? "Running" : "Failed"),
      loopPaused: false,
      openedAt: ago((started ?? 0) + 1),
      closedAt: failure === null ? null : ago(1),
      attempts:
        started === null
          ? []
          : [
              AttemptSummaryView.make({
                id: AttemptId.make(`${id}-1`),
                number: AttemptNumber.make(1),
                worker,
                workerAccess: LocalWorkerAccess.make(),
                brain,
                agent: AgentName.make("developer"),
                operatorIntervened: false,
                startedAt: ago(started),
                outcome: failure === null ? null : FailedAttemptView.make({ failure }),
                endedAt: failure === null ? null : ago(1),
                salvage: null,
              }),
            ],
      approval: null,
      runAgain: null,
      pullRequestUrl: null,
      failureUnresolved: failure !== null,
      can: runCan({}),
    });
  const running = (
    of: RunSummaryView,
    on: BoardItemLink | null,
    call: readonly [tool: string, input: Schema.Json] | null,
  ) => {
    const [attempt] = of.attempts;
    if (attempt === undefined) throw new Error(`${of.id} has no attempt`);
    return RunningAttemptView.make({
      run: of,
      attempt,
      item: on,
      lastActivityAt: ago(0),
      currentCall: call === null ? null : ToolCallView.make({ tool: call[0], input: call[1] }),
      warnings: [],
    });
  };
  const failureNeed = (of: RunSummaryView, failure: FailureView, kills = false) =>
    RunFailureNeed.make({
      id: `run-failure:${of.id}`,
      repository: of.repository,
      runId: of.id,
      loop: of.loop,
      failure,
      outOfMemory: kills
        ? OutOfMemoryKills.make({
            kills: 1,
            memoryMib: ContainerMemoryMib.make(8192),
            processes: [],
          })
        : null,
      brain: of.attempts[0]?.brain ?? null,
      worker,
      startedAt: of.attempts[0]?.startedAt ?? null,
      ...completion(`run-failure:${of.id}`, { title: "Failed", message: "Failed." }),
    });

  const menus = item(usine, 2017, "Desktop app: a right-click menu on rows, cards, and tabs");
  const preflight = item(usine, 2005, "Start the server when workers fail their preflight check");
  const yaml = item(usine, 1998, "Keep a loop's unsaved YAML when the revision changes");
  const again = item(
    usine,
    2016,
    "Desktop app: Run again replaces another run that is still in progress",
  );
  const againPull = item(usine, 2035, "Keep the open run", "pr");
  const restart = item(
    usine,
    2041,
    "macOS: Restart to update installs the new desktop app and doesn't start it",
  );
  const lanes = item(usine, 1987, "Hide the lanes that no loop reads");
  const pricing = item(website, 87, "Pricing page: the plans don't line up on phones");
  const checks = item(website, 90, "Run the accessibility checks on every page");

  const agentFailure = AgentFailureView.make({ message: "The agent's process ended." });
  const question = QuestionFailureView.make({ question: "Hide the lanes, or show them empty?" });
  const approvalRun = run("run-2017", "usine/start-dev", menus, opus, null);
  const memoryRun = run("run-2005", "usine/start-dev-fast", preflight, sonnet, 72, agentFailure);
  const questionRun = run("run-1987", "usine/start-dev", lanes, opus, 40, question);
  const reviewRun = run("run-2016", "usine/review-pr", againPull, sol, 4);
  const restartRun = run("run-2041", "usine/start-dev", restart, opus, 22);
  const auditRun = run("run-audit", "usine/nightly-audit", null, sonnet, 6);
  const pricingRun = run("run-87", "website/start-dev", pricing, sol, 33, agentFailure, website);
  const checksRun = run("run-90", "website/start-dev", checks, opus, 50, null, website);

  const finishPr = LoopName.make("usine/finish-pr");
  const ask = CycleBudgetAsk.make({
    id: CycleBudgetAskId.make("budget-1998"),
    itemKey: yaml.itemKey,
    repository: usine,
    loop: finishPr,
    limit: CycleLimit.make(10),
    counts: [
      LoopCycleCount.make({
        loop: LoopName.make("usine/review-pr"),
        admitted: CycleCount.make(4),
        completed: CycleCount.make(4),
      }),
      LoopCycleCount.make({
        loop: finishPr,
        admitted: CycleCount.make(10),
        completed: CycleCount.make(10),
      }),
    ],
  });
  const needs: ReadonlyArray<NeedView> = [
    ApprovalNeed.make({
      id: "approval:run-2017",
      repository: usine,
      runId: approvalRun.id,
      loop: approvalRun.loop,
      item: menus,
      brain: opus,
      approvalDecision: ApprovalDecision.make({
        required: true,
        basis: "condition",
        condition: 'item.labelEvents["ready-for-agent"].actor.type != "User"',
        error: null,
        askLabel: "ready-for-agent",
        labels: [
          ApprovalLabel.make({
            label: "ready-for-agent",
            actor: "usine-supervisor",
            actorType: "Bot",
          }),
        ],
      }),
      ...completion("approval:run-2017", { title: "Approval needed", message: "Approval." }),
    }),
    failureNeed(memoryRun, agentFailure, true),
    CycleBudgetNeed.make({
      id: "cycle-budget:budget-1998",
      ask,
      itemLabel: `${usine}#1998`,
      itemUrl: yaml.url,
      brain: opus,
      ...completion("cycle-budget:budget-1998", { title: "Budget", message: "Budget." }),
    }),
    failureNeed(questionRun, question),
    failureNeed(pricingRun, agentFailure),
    BackgroundWaitNeed.make({
      id: "background-wait:run-90",
      repository: website,
      runId: checksRun.id,
      loop: checksRun.loop,
      itemKey: checks.itemKey,
      attemptId: AttemptId.make("run-90-1"),
      sessionId: AgentSessionId.make("parent"),
      target: ParentTarget.make(),
      since: DateTime.makeUnsafe(ago(16)),
      work: [BackgroundWork.make({ id: "axe", kind: "command", description: "axe --all" })],
      brain: opus,
      worker,
      startedAt: checksRun.attempts[0]?.startedAt ?? null,
      ...completion("background-wait:run-90", {
        title: "Background work",
        message: "The session has answered. command: axe --all",
      }),
    }),
  ];
  const project = (id: string, repository: RepositoryName, runs: ReadonlyArray<RunSummaryView>) =>
    NavigationProjectView.make({
      id: ProjectId.make(id),
      name: repository,
      repository,
      repositories: [repository],
      status: "needs-you",
      preflightFindings: [],
      runs,
    });
  const task = (repository: RepositoryName, ...items: [BoardItemLink, ...Array<BoardItemLink>]) =>
    TaskIdentityView.make({ ...items[0], repository, items });
  return {
    overview: ReadyNavigationView.make({
      projects: [
        project("usine", usine, [
          approvalRun,
          memoryRun,
          questionRun,
          reviewRun,
          restartRun,
          auditRun,
        ]),
        project("website", website, [pricingRun, checksRun]),
      ],
      loops: [],
      webPages: "all",
      identities: [
        task(usine, menus),
        task(usine, preflight),
        task(usine, yaml),
        task(usine, lanes),
        task(usine, again, againPull),
        task(usine, restart),
        task(website, pricing),
        task(website, checks),
      ],
    }),
    needs,
    desk: DeskView.make({
      running: [
        running(reviewRun, againPull, ["Read", { path: "apps/rune/src/state/run/actions.rs" }]),
        running(restartRun, restart, ["Bash", { command: "cargo test -p usine-rune updates" }]),
        running(auditRun, null, null),
        running(checksRun, checks, null),
      ],
      notMoving: [],
      lastOutcomes: [],
      workers: [],
      polls: [],
    }),
  };
};
