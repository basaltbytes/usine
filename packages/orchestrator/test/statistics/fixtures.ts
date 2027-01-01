import { Agent, AgentName, AgentPersona } from "@usine/core/agent";
import { BrainSpec, Effort, Harness, ModelId } from "@usine/core/agent/brain";
import {
  Attempt,
  AttemptId,
  AttemptNumber,
  AttemptTask,
  OutOfMemoryKills,
} from "@usine/core/attempt";
import type { AttemptOutcome } from "@usine/core/attempt/outcome";
import { type AttemptStart, StartedByEvent, StartedByRetry } from "@usine/core/attempt/start";
import { EventId } from "@usine/core/event";
import type { LoopName } from "@usine/core/loop";
import { Run, RunId } from "@usine/core/run";
import { RunApproval } from "@usine/core/run/approval";
import type * as RunState from "@usine/core/run/state";
import { StepName } from "@usine/core/step";
import { ContainerMemoryMib, WorkerName } from "@usine/core/worker";
import { AttemptSummary, RunSummary } from "@usine/engine/run-reader";
import { DateTime, Option } from "effect";
import { StreamName, PluginName } from "@usine/core/plugin";
import { RepositoryName } from "@usine/core/repository";
import { ItemContentHash, ItemProjection } from "@usine/engine/item-projection";
import { GitHubItemNumber, gitHubItemKey } from "@usine/github/item";

const repository = RepositoryName.make("basaltbytes/usine");

export const issue = (number: number, pullRequests: ReadonlyArray<number>) =>
  ItemProjection.make({
    itemKey: gitHubItemKey(repository, number),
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
      state: "CLOSED",
      stateReason: null,
      createdAt: "2026-10-19T10:00:00Z",
      updatedAt: "2026-10-22T08:00:00Z",
      closedAt: "2026-10-22T08:00:00Z",
      author: { login: "PhilDL" },
      issueType: null,
      milestone: null,
      labels: { totalCount: 0, nodes: [] },
      assignees: { totalCount: 0, nodes: [] },
      comments: { totalCount: 0, nodes: [] },
      closedByPullRequestsReferences: {
        totalCount: pullRequests.length,
        nodes: pullRequests.map((pr) => ({
          number: pr,
          state: "MERGED",
          isDraft: false,
          url: `https://github.com/basaltbytes/usine/pull/${pr}`,
        })),
      },
    },
  });
export const mergedPullRequest = (number: number, mergedAt: string) =>
  ItemProjection.make({
    itemKey: gitHubItemKey(repository, number),
    repository: Option.some(repository),
    source: PluginName.make("github"),
    stream: StreamName.make("github.pr"),
    ordinal: GitHubItemNumber.make(number),
    contentHash: ItemContentHash.make(`pr-${number}`),
    payload: {
      number,
      title: `Pull request ${number}`,
      body: "",
      url: `https://github.com/basaltbytes/usine/pull/${number}`,
      state: "MERGED",
      isDraft: false,
      merged: true,
      createdAt: "2026-10-20T09:00:00Z",
      updatedAt: mergedAt,
      mergedAt,
      author: { login: "usine-bot" },
      baseRefName: "main",
      headRefName: `fix/${number}`,
      headRefOid: "410607d",
      additions: 1,
      deletions: 1,
      changedFiles: 1,
      reviewDecision: null,
      mergeable: "UNKNOWN",
      mergeStateStatus: "UNKNOWN",
      statusCheckRollup: null,
      labels: { totalCount: 0, nodes: [] },
      reviewRequests: { totalCount: 0, nodes: [] },
      reviews: { totalCount: 0, nodes: [] },
      reviewThreads: { totalCount: 0, nodes: [] },
      comments: { totalCount: 0, nodes: [] },
      closingIssuesReferences: { totalCount: 0, nodes: [] },
    },
  });

export const at = (instant: string) => DateTime.makeUnsafe(`2026-10-${instant}:00.000Z`);
export const opus = BrainSpec.make({
  harness: Harness.make("claude"),
  model: ModelId.make("claude-opus"),
  options: { effort: Effort.make("high") },
});
export const gpt = BrainSpec.make({
  harness: Harness.make("codex"),
  model: ModelId.make("gpt-5"),
  options: { effort: Effort.make("high") },
});
export const agentOf = (name: string, brain: BrainSpec) =>
  Agent.make({
    name: AgentName.make(name),
    brain,
    persona: AgentPersona.make("Work."),
  });

interface AttemptPlan {
  readonly worker: string;
  readonly startedAt: string;
  readonly outcome?: AttemptOutcome;
  readonly endedAt?: string;
  readonly start?: AttemptStart;
  readonly memoryKills?: number;
  /** The agent selected for the attempt, if not the run's. */
  readonly agent?: Agent;
}

const attempts = (runId: string, agent: Agent, plans: ReadonlyArray<AttemptPlan>) =>
  plans.map((plan, index) =>
    Attempt.make({
      id: AttemptId.make(`${runId}/${index + 1}`),
      runId: RunId.make(runId),
      stepName: StepName.make("run"),
      worker: WorkerName.make(plan.worker),
      number: AttemptNumber.make(index + 1),
      brain: (plan.agent ?? agent).brain,
      task: AttemptTask.make("Work on it."),
      agent: (plan.agent ?? agent).name,
      operatorIntervened: false,
      outOfMemory:
        plan.memoryKills === undefined
          ? Option.none()
          : Option.some(
              OutOfMemoryKills.make({
                kills: plan.memoryKills,
                memoryMib: ContainerMemoryMib.make(6656),
              }),
            ),
      parentModel: Option.none(),
      startedAt: at(plan.startedAt),
      outcome: Option.fromUndefinedOr(plan.outcome),
      endedAt: Option.map(Option.fromUndefinedOr(plan.endedAt), at),
      salvage: Option.none(),
      start: Option.some(
        plan.start ??
          (index === 0 ? StartedByEvent.make() : StartedByRetry.make({ operator: Option.none() })),
      ),
    }),
  );

interface RunPlan {
  readonly id: string;
  readonly item: number;
  readonly loop: LoopName;
  readonly agent: Agent;
  readonly state: RunState.RunState;
  readonly openedAt: string;
  readonly closedAt?: string;
  readonly approvedAt?: string;
  readonly attempts?: ReadonlyArray<AttemptPlan>;
}

export const summary = (plan: RunPlan) =>
  RunSummary.make({
    itemKey: gitHubItemKey(repository, plan.item),
    run: Run.make({
      id: RunId.make(plan.id),
      eventId: EventId.make(`event-${plan.id}`),
      loop: plan.loop,
      state: plan.state,
      openedAt: at(plan.openedAt),
    }),
    pullRequestUrl: null,
    attempts: attempts(plan.id, plan.agent, plan.attempts ?? []).map((attempt) =>
      AttemptSummary.make(attempt),
    ),
    resolvedFailureAttemptId: Option.none(),
    closedAt: Option.map(Option.fromUndefinedOr(plan.closedAt), at),
    approval: Option.map(Option.fromUndefinedOr(plan.approvedAt), (approvedAt) =>
      RunApproval.make({ approvedAt: at(approvedAt), source: Option.none() }),
    ),
    runAgain: Option.none(),
    repository,
    agent: plan.agent,
  });
