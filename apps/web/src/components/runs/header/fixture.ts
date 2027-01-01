import { sessionView } from "@usine/api/session";
import { brainView } from "@usine/api/brain";
import { BoardItemLink } from "@usine/api/board";
import { coreMessage } from "@usine/api/messages";
import { ReadyNavigationView, TaskIdentityView } from "@usine/api/overview";
import {
  AgentFailureView,
  AttemptView,
  AwaitingCiAttemptView,
  CanceledAttemptView,
  FailedAttemptView,
  LocalWorkerAccess,
  PoolUsageView,
  RunDetailView,
  RunDurationView,
  type RunStateTag,
  RunUsageView,
  RunView,
  SessionUsageView,
  SucceededAttemptView,
  UsageCostView,
} from "@usine/api/run";
import { AgentName } from "@usine/core/agent";
import { BrainSpec, Effort, Harness, ModelId } from "@usine/core/agent/brain";
import { BillingPool } from "@usine/core/agent/pool";
import { AgentSessionId, ParentSession, TokenCount, UsdAmount } from "@usine/core/agent/session";
import { AttemptId, AttemptNumber, AttemptTask, OutOfMemoryKills } from "@usine/core/attempt";
import { CiHandoff } from "@usine/core/ci";
import { ItemKey, ItemRef, PullRequestNumber } from "@usine/core/item";
import { LoopName } from "@usine/core/loop";
import { PluginName, StreamName } from "@usine/core/plugin";
import { CommitSha, RepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { ApprovalDecision, ApprovalLabel } from "@usine/core/run/approval";
import { ContainerMemoryMib, WorkerName } from "@usine/core/worker";
import { Option } from "effect";
import { runCan } from "~/lib/testing/run-can";
import { runState } from "~/lib/testing/run-state";

const repository = RepositoryName.make("basaltbytes/usine");
const claude = BrainSpec.make({
  harness: Harness.make("claude"),
  model: ModelId.make("claude-opus-5-6"),
  options: { effort: Effort.make("high") },
});
const sonnet = BrainSpec.make({
  ...claude,
  model: ModelId.make("claude-sonnet-5-6"),
  options: { effort: Effort.make("medium") },
});
const codex = BrainSpec.make({
  harness: Harness.make("codex"),
  model: ModelId.make("gpt-5.6-sol"),
  options: { effort: Effort.make("high") },
});

const link = (kind: "issue" | "pr", number: number, title: string, state: BoardItemLink["state"]) =>
  BoardItemLink.make({
    itemKey: ItemKey.make(`github:${repository}:${number}`),
    kind,
    number: PullRequestNumber.make(number),
    title,
    url: `https://github.com/${repository}/${kind === "pr" ? "pull" : "issues"}/${number}`,
    state,
  });

const longTail =
  " when the update was downloaded while a run was still attached to the local server and the window was closed from the menu bar";

/** Every state of the run header that the design shows. */
export const headerStates = [
  "running",
  "second",
  "approval",
  "ci",
  "reconnecting",
  "failed",
  "succeeded",
  "canceled",
  "scheduled",
  "review",
] as const;
export type HeaderState = (typeof headerStates)[number];

/** The run state of each header state whose run isn't running. */
const stateTags = new Map<HeaderState, RunStateTag>([
  ["approval", "Waiting"],
  ["ci", "AwaitingCi"],
  ["failed", "Failed"],
  ["succeeded", "Succeeded"],
  ["canceled", "Canceled"],
]);

export const headerRunId = RunId.make("03c779521d6cfccc8974c55e63753c2f");

interface HeaderFixture {
  readonly detail: RunDetailView;
  readonly overview: ReadyNavigationView;
}

/** Returns a run in `state` as its page reads it, with the navigation that names its items. */
export const headerFixture = (
  state: HeaderState,
  { now = Date.now(), long = false }: { readonly now?: number; readonly long?: boolean } = {},
): HeaderFixture => {
  const ago = (minutes: number) => new Date(now - minutes * 60_000 - 8_000).toISOString();
  const scheduled = state === "scheduled";
  const review = state === "review";
  const tail = long ? longTail : "";
  const issue = review
    ? link(
        "issue",
        2016,
        `Desktop app: Run again replaces another run that is still in progress${tail}`,
        "issue-open",
      )
    : link(
        "issue",
        2041,
        `macOS: Restart to update installs the new desktop app and doesn't start it${tail}`,
        "issue-open",
      );
  const pullRequest = review
    ? link("pr", 2035, "Keep the open run", "pr-open")
    : state === "ci" || state === "succeeded"
      ? link("pr", 2048, "Start the app", state === "succeeded" ? "pr-merged" : "pr-open")
      : null;
  const item = review && pullRequest !== null ? pullRequest : issue;
  const brain = scheduled ? sonnet : review ? codex : claude;
  const agent = AgentName.make(review ? "reviewer" : "developer");
  const attempt = (
    number: number,
    started: number,
    ended: number | null,
    outcome: AttemptView["outcome"],
  ) =>
    AttemptView.make({
      id: AttemptId.make(`attempt-${number}`),
      number: AttemptNumber.make(number),
      worker: WorkerName.make("boat-pool"),
      workerAccess: LocalWorkerAccess.make(),
      brain: brainView(brain),
      task: AttemptTask.make("Start the app after the update."),
      agent,
      operatorIntervened: false,
      startedAt: ago(started),
      outcome,
      endedAt: ended === null ? null : new Date(now - ended * 60_000).toISOString(),
      salvage: null,
      outOfMemory:
        state === "failed"
          ? OutOfMemoryKills.make({
              kills: 1,
              memoryMib: ContainerMemoryMib.make(8192),
              processes: [],
            })
          : null,
    });
  const lost = FailedAttemptView.make({
    failure: AgentFailureView.make({ message: "The agent's process ended." }),
  });
  const attempts = {
    running: [attempt(1, 22, null, null)],
    second: [attempt(1, 23, 15, lost), attempt(2, 14, null, null)],
    approval: [],
    ci: [attempt(1, 27, 5, AwaitingCiAttemptView.make())],
    reconnecting: [attempt(1, 22, null, null)],
    failed: [attempt(1, 27, 5, lost)],
    succeeded: [attempt(1, 27, 5, SucceededAttemptView.make())],
    canceled: [attempt(1, 27, 5, CanceledAttemptView.make())],
    scheduled: [attempt(1, 6, null, null)],
    review: [attempt(1, 4, null, null)],
  }[state];
  const open = !["failed", "succeeded", "canceled"].includes(state);
  const running = attempts.at(-1)?.outcome === null;
  const ended = attempts.filter(({ outcome }) => outcome !== null);
  const session = sessionView(
    ParentSession.make({ id: AgentSessionId.make("parent"), agent, brain }),
  );
  const pool = BillingPool.make("claudePlan");
  const tokens = TokenCount.make(265_900);
  const cost = UsageCostView.make({ usd: UsdAmount.make(4.12), estimate: true });
  const usage = RunUsageView.make({
    tokens,
    pools: [PoolUsageView.make({ pool, label: "Claude plan", tokens, cost })],
    sessions: attempts
      .slice(0, 1)
      .map(({ id }) => SessionUsageView.make({ attemptId: id, session, pool, tokens, cost })),
  });
  const scheduleKey = ItemKey.make("schedule:nightly-audit");
  const loop = scheduled
    ? `usine/nightly-audit${long ? "-of-production-dependencies-and-container-images" : ""}`
    : review
      ? "usine/review-pr"
      : "usine/start-dev";
  const run = RunView.make({
    id: headerRunId,
    itemKey: scheduled ? scheduleKey : item.itemKey,
    item: scheduled
      ? ItemRef.make({
          key: scheduleKey,
          source: PluginName.make("schedule"),
          stream: StreamName.make("schedule.tick"),
          label: "Schedule",
          url: Option.none(),
        })
      : ItemRef.make({
          key: item.itemKey,
          source: PluginName.make("github"),
          stream: StreamName.make(review ? "github.pr" : "github.issue"),
          label: `${repository}#${item.number}`,
          url: Option.some(new URL(item.url)),
        }),
    loop: LoopName.make(loop),
    repository,
    agent,
    agentBrain: brainView(brain),
    state: runState(stateTags.get(state) ?? "Running"),
    ciWait:
      state === "ci"
        ? CiHandoff.make({
            pullRequest: PullRequestNumber.make(2048),
            head: CommitSha.make("a".repeat(40)),
            fixLoop: LoopName.make("usine/fix-ci"),
            timeoutSeconds: 1800,
            onGreen: [],
            loopLabels: "recorded",
          })
        : null,
    reconnecting:
      state === "reconnecting"
        ? coreMessage("run.reconnecting", {
            worker: "boat-pool",
            error: "The machine can't be reached",
          })
        : null,
    loopPaused: false,
    openedAt: ago(28),
    closedAt: open ? null : ago(5),
    task: "Start the app after the update.",
    attempts,
    approval: null,
    approvalDecision: ApprovalDecision.make({
      required: state === "approval",
      basis: "condition",
      condition: 'item.labelEvents["ready-for-agent"].actor.type != "User"',
      error: null,
      askLabel: "ready-for-agent",
      labels: [
        ApprovalLabel.make({ label: "desktop", actor: "PhilDL", actorType: "User" }),
        ApprovalLabel.make({
          label: "ready-for-agent",
          actor: state === "approval" ? "usine-supervisor" : "PhilDL",
          actorType: state === "approval" ? "Bot" : "User",
        }),
        ApprovalLabel.make({ label: "bug", actor: null, actorType: null }),
      ],
    }),
    runAgain: null,
    resultMessage: null,
    pullRequestUrl: state === "succeeded" ? (pullRequest?.url ?? null) : null,
    failureUnresolved: state === "failed",
    can: runCan({
      approve: state === "approval",
      cancel: open,
      retry: state === "failed",
      editAndRetry: state === "failed",
      retryWithCurrentAgent: state === "failed",
      resolveFailure: state === "failed",
      runAgain: state === "succeeded" || state === "canceled",
    }),
  });
  const members = pullRequest === null ? [issue] : [issue, pullRequest];
  return {
    detail: RunDetailView.make({
      run,
      agentDefinitionChanged: false,
      eventDedupKey: "event",
      eventPayload: scheduled
        ? {
            tick: {
              cron: "50 15 * * *",
              tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
            },
          }
        : {
            number: item.number,
            title: item.title,
            url: item.url,
            state: "OPEN",
            labels: { nodes: [{ name: "desktop" }, { name: "ready-for-agent" }, { name: "bug" }] },
          },
      transcript: [],
      sessionState: [],
      earlierTranscript: [],
      worker: attempts.at(-1)?.worker ?? null,
      duration: RunDurationView.make({
        endedMillis: ended.reduce(
          (sum, { startedAt, endedAt }) =>
            sum + Date.parse(endedAt ?? startedAt) - Date.parse(startedAt),
          0,
        ),
        runningSince: running ? (attempts.at(-1)?.startedAt ?? null) : null,
        unmeasured: 0,
      }),
      usage,
    }),
    overview: ReadyNavigationView.make({
      projects: [],
      loops: [],
      webPages: "all",
      identities: scheduled
        ? []
        : [TaskIdentityView.make({ ...issue, repository, items: members })],
    }),
  };
};
