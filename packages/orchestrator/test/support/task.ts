import { StreamName, PluginName } from "@usine/core/plugin";
import { noEffectApplications } from "./loop-labels.ts";
import { memoryWalkthroughReviewStoreLayer } from "../../src/walkthrough-review/memory.ts";
import { noStepOutputs } from "./step-outputs.ts";
import { memoryActivityLog } from "./activity.ts";
import { noMergeRecords } from "./merges.ts";
import type { PullRequestMerges } from "@usine/engine/pull-request-merges";
import {
  StepOutput,
  StepOutputName,
  StepOutputSha256,
  StepOutputType,
} from "@usine/core/step/output";
import { StepOutputStore } from "@usine/engine/step-outputs";
import { jsonKey } from "@usine/core/json-key";
import { boardHistory } from "./run-reader.ts";
import { configurationLayer } from "./configuration.ts";
import { fixedInstanceLayer } from "./current-instance.ts";
import { AttentionAcknowledgements } from "@usine/engine/attention";
import { UsineConfig } from "@usine/config/factory";
import { LoadedInstance } from "@usine/config/instance";
import { Agent, AgentName, AgentPersona } from "@usine/core/agent";
import { Effort, Harness, BrainSpec, ModelId } from "@usine/core/agent/brain";
import { Attempt, AttemptId, AttemptNumber, AttemptTask } from "@usine/core/attempt";
import { AgentFailure } from "@usine/core/attempt/failure";
import { AttemptCanceled, AttemptFailed, AttemptSucceeded } from "@usine/core/attempt/outcome";
import { DedupKey, Event, EventId } from "@usine/core/event";
import { LoopName } from "@usine/core/loop";
import { OperatorLogin } from "@usine/core/operator";
import { CommitSha, RepositoryName, RepositoryRevision } from "@usine/core/repository";
import { Run, RunId } from "@usine/core/run";
import { RunAgain } from "@usine/core/run/again";
import * as RunState from "@usine/core/run/state";
import { Step, StepName } from "@usine/core/step";
import { Comment, Commit, Issue, PullRequest, StepResult } from "@usine/core/step/result";
import { WorkerName } from "@usine/core/worker";
import {
  ItemContentHash,
  ItemProjection,
  ItemProjectionReader,
} from "@usine/engine/item-projection";
import { RunNotFoundError, UnconfirmedStops } from "@usine/engine/engine";
import { LoopControl } from "@usine/engine/loop-control";
import { RepositoryLabelProjectionReader } from "@usine/engine/repository-label-projection";
import { RunEvent, RunReader, RunSnapshot, summarizeRun } from "@usine/engine/run-reader";
import { DateTime, Effect, Layer, Option, Ref, Schema } from "effect";
import { OperatorObservation } from "../../src/operator/operator.ts";
import { GitHubItemNumber, gitHubItemKey } from "@usine/github/item";
import { IssueNumber } from "@usine/core/item";
import { celWithSources, sourceReportsLayer } from "./sources.ts";
import { WorkerStatus } from "../../src/worker-status.ts";
import { noCycleBudgets } from "./polling.ts";
import { catalogPools } from "./pools.ts";

export const repository = RepositoryName.make("basaltbytes/usine");
export const brain = BrainSpec.make({
  harness: Harness.make("codex"),
  model: ModelId.make("gpt-5.6-sol"),
  options: { effort: Effort.make("high") },
});
export const developer = Agent.make({
  name: AgentName.make("developer"),
  brain,
  persona: AgentPersona.make("Build it."),
});

export const config = Schema.decodeEffect(UsineConfig)({
  version: 1,
  repos: [
    {
      name: repository,
      lanes: [
        { name: "Ready", sources: [{ label: "ready" }] },
        { name: "In review", sources: [{ label: "ready-for-review" }, { state: "pr-open" }] },
        { name: "Done", sources: [{ state: "issue-closed" }, { state: "pr-merged" }] },
      ],
    },
  ],
});
export const instance = Effect.gen(function* () {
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

export const at = (iso: string) => DateTime.makeUnsafe(iso);
export const pullUrl = (number: number, owner: RepositoryName = repository) =>
  `https://github.com/${owner}/pull/${number}`;

export const issue = (
  number: number,
  title: string,
  closingPullRequests: ReadonlyArray<number> = [],
  owner: RepositoryName = repository,
) =>
  ItemProjection.make({
    itemKey: gitHubItemKey(owner, number),
    repository: Option.some(owner),
    source: PluginName.make("github"),
    stream: StreamName.make("github.issue"),
    ordinal: GitHubItemNumber.make(number),
    contentHash: ItemContentHash.make(`issue-${number}`),
    payload: {
      number,
      title,
      body: "",
      url: `https://github.com/${owner}/issues/${number}`,
      state: "OPEN",
      stateReason: null,
      createdAt: "2026-10-01T10:00:00Z",
      updatedAt: "2026-10-01T10:00:00Z",
      closedAt: null,
      author: { login: "PhilDL" },
      issueType: null,
      milestone: null,
      labels: { totalCount: 1, nodes: [{ name: "bug" }] },
      assignees: { totalCount: 0, nodes: [] },
      comments: { totalCount: 0, nodes: [] },
      closedByPullRequestsReferences: {
        totalCount: closingPullRequests.length,
        nodes: closingPullRequests.map((pr) => ({
          number: pr,
          state: "OPEN",
          isDraft: false,
          url: pullUrl(pr, owner),
        })),
      },
    },
  });

export const pullRequest = (
  number: number,
  title: string,
  state: { readonly merged: boolean; readonly mergeable: string },
) =>
  ItemProjection.make({
    itemKey: gitHubItemKey(repository, number),
    repository: Option.some(repository),
    source: PluginName.make("github"),
    stream: StreamName.make("github.pr"),
    ordinal: GitHubItemNumber.make(number),
    contentHash: ItemContentHash.make(`pr-${number}`),
    payload: {
      number,
      title,
      body: "",
      url: pullUrl(number),
      state: state.merged ? "MERGED" : "OPEN",
      isDraft: false,
      merged: state.merged,
      createdAt: "2026-10-02T10:00:00Z",
      updatedAt: "2026-10-02T10:00:00Z",
      mergedAt: state.merged ? "2026-10-03T10:00:00Z" : null,
      author: { login: "usine-bot" },
      baseRefName: "main",
      baseRefOid: "c".repeat(40),
      headRefName: `fix/${number}`,
      headRefOid: "a".repeat(40),
      additions: 1,
      deletions: 1,
      changedFiles: 1,
      reviewDecision: null,
      mergeable: state.mergeable,
      mergeStateStatus: "UNKNOWN",
      statusCheckRollup: null,
      labels: { totalCount: 1, nodes: [{ name: "ready-for-review" }] },
      reviewRequests: { totalCount: 0, nodes: [] },
      reviews: { totalCount: 0, nodes: [] },
      reviewThreads: { totalCount: 0, nodes: [] },
      comments: { totalCount: 0, nodes: [] },
      closingIssuesReferences: { totalCount: 0, nodes: [] },
    },
  });

export const attempt = (
  runId: RunId,
  number: number,
  startedAt: string,
  outcome: Attempt["outcome"],
  endedAt: Option.Option<string>,
) =>
  Attempt.make({
    id: AttemptId.make(`${runId}/${number}`),
    runId,
    stepName: StepName.make("run"),
    number: AttemptNumber.make(number),
    worker: WorkerName.make("local"),
    brain,
    parentModel: Option.none(),
    task: AttemptTask.make("Do the work."),
    agent: developer.name,
    operatorIntervened: false,
    startedAt: at(startedAt),
    outcome,
    endedAt: Option.map(endedAt, at),
    salvage: Option.none(),
  });

export const summary = (
  id: string,
  item: number,
  loop: string,
  state: RunState.RunState,
  openedAt: string,
  attempts: (runId: RunId) => ReadonlyArray<Attempt>,
  result: Option.Option<StepResult> = Option.none(),
  runAgain: Option.Option<RunAgain> = Option.none(),
  /** The labels the Item had when the Run's Event was recorded; none for an empty payload. */
  eventLabels: ReadonlyArray<string> = [],
  /** The lane name stored with the Run's Event; none for an Event recorded before lanes were. */
  lane: Option.Option<string> = Option.none(),
) => {
  const runId = RunId.make(id);
  return RunSnapshot.make({
    event: Event.make({
      id: EventId.make(`event-${id}`),
      dedupKey: DedupKey.make(`event/${id}`),
      payload:
        eventLabels.length === 0
          ? {}
          : {
              labels: {
                totalCount: eventLabels.length,
                nodes: eventLabels.map((name) => ({ name })),
              },
            },
      receivedAt: at(openedAt),
    }),
    revision: RepositoryRevision.make("main"),
    permissions: "write",
    itemKey: gitHubItemKey(repository, item),
    run: Run.make({
      id: runId,
      eventId: EventId.make(`event-${id}`),
      loop: LoopName.make(loop),
      state,
      openedAt: at(openedAt),
    }),
    step: Step.make({ runId, name: StepName.make("run"), result }),
    attempts: attempts(runId).map((attempt, index, all) =>
      index === all.length - 1 ? Attempt.make({ ...attempt, result }) : attempt,
    ),
    resolvedFailureAttemptId: Option.none(),
    closedAt: Option.none(),
    approval: Option.none(),
    lane,
    runAgain,
    repository,
    task: AttemptTask.make("Do the work."),
    agent: developer,
    openedWith: developer,
  });
};

/** Returns the fact that a Run opened issue `number`. */
export const openedIssue = (number: number, title: string) =>
  Issue.make({
    number: IssueNumber.make(number),
    title,
    url: new URL(`https://github.com/${repository}/issues/${number}`),
    at: at("2026-10-02T09:10:00.000Z"),
  });

export const succeeded = Option.some(AttemptSucceeded.make());

/**
 * Returns output `walkthrough` of commit `commit` repeated, whose content was written at commit
 * `pin` repeated.
 */
export const walkthrough = (commit: string, title: string, pin = commit) => {
  const content = { format: 1, title, commit: pin.repeat(40) };
  const text = jsonKey(content);
  return StepOutput.make({
    name: StepOutputName.make("walkthrough"),
    type: StepOutputType.make("balade.walkthrough"),
    commit: Option.some(CommitSha.make(commit.repeat(40))),
    content,
    size: new TextEncoder().encode(text).length,
    // The store keeps the digest the executor computed; these tests don't check it.
    sha256: StepOutputSha256.make(commit.repeat(64)),
  });
};
/** The plan Run's walkthrough, of a commit before the head of PR #41 that its Attempt pushed. */
export const planWalkthrough = walkthrough("b", "Plan");
/** The review Run's walkthrough, of the head of PR #41. */
export const reviewWalkthrough = walkthrough("a", "Review");

/**
 * Issue #40 with PR #41, linked by the plan Run's result, and PR #42, linked by the issue's closing
 * reference. The plan Run also opened issue #50, which has no links.
 */
export const items = [
  pullRequest(42, "Fix the flaky reader test", { merged: false, mergeable: "CONFLICTING" }),
  pullRequest(41, "Plan the reader rework", { merged: true, mergeable: "UNKNOWN" }),
  issue(50, "Unrelated issue"),
  issue(40, "Rework the reader", [42]),
];

export const runs = [
  summary(
    "run-plan",
    40,
    "plan",
    RunState.Succeeded.make(),
    "2026-10-02T09:00:00.000Z",
    (runId) => [
      attempt(
        runId,
        1,
        "2026-10-02T08:00:00.000Z",
        Option.some(AttemptFailed.make({ failure: AgentFailure.make({ message: "Retry" }) })),
        Option.some("2026-10-02T08:05:00.000Z"),
      ),
      attempt(
        runId,
        2,
        "2026-10-02T09:00:00.000Z",
        succeeded,
        Option.some("2026-10-02T09:20:00.000Z"),
      ),
    ],
    Option.some(
      StepResult.make({
        message: "Opened the plan.",
        facts: [
          Commit.make({ sha: CommitSha.make("b".repeat(40)), summary: "First plan commit" }),
          Commit.make({ sha: CommitSha.make("a".repeat(40)), summary: "Second plan commit" }),
          PullRequest.make({
            number: 41,
            base: Option.some(CommitSha.make("c".repeat(40))),
            url: new URL(pullUrl(41)),
            head: Option.some(CommitSha.make("a".repeat(40))),
          }),
          Comment.make({
            url: new URL(`https://github.com/${repository}/issues/40#issuecomment-1`),
            kind: "issue-comment",
            at: Option.none(),
          }),
          openedIssue(50, "Unrelated issue"),
        ],
        outputs: [planWalkthrough.ref],
      }),
    ),
    Option.none(),
    ["bug", "READY"],
  ),
  summary(
    "run-dev",
    40,
    "start-dev",
    RunState.Failed.make(),
    "2026-10-03T09:00:00.000Z",
    (runId) => [
      attempt(
        runId,
        1,
        "2026-10-03T09:00:00.000Z",
        Option.some(
          AttemptFailed.make({ failure: AgentFailure.make({ message: "Checks failed" }) }),
        ),
        Option.some("2026-10-03T09:30:00.000Z"),
      ),
      Attempt.make({
        ...attempt(
          runId,
          2,
          "2026-10-03T10:00:00.000Z",
          Option.some(
            AttemptFailed.make({ failure: AgentFailure.make({ message: "Checks failed" }) }),
          ),
          Option.some("2026-10-03T10:30:00.000Z"),
        ),
        // A failed Attempt keeps the comments it posted on the Attempt itself.
        comments: [
          Comment.make({
            url: new URL(`https://github.com/${repository}/issues/40#issuecomment-2`),
            kind: "issue-comment",
            at: Option.some(at("2026-10-03T10:10:00.000Z")),
          }),
        ],
      }),
    ],
    Option.none(),
    Option.none(),
    ["ready"],
    Option.some("Old name"),
  ),
  summary(
    "run-review",
    41,
    "review-pr",
    RunState.Succeeded.make(),
    "2026-10-04T09:00:00.000Z",
    (runId) => [
      attempt(
        runId,
        1,
        "2026-10-04T09:00:00.000Z",
        succeeded,
        Option.some("2026-10-04T09:12:00.000Z"),
      ),
    ],
    Option.some(
      StepResult.make({
        message: "Reviewed.",
        facts: [
          Comment.make({
            url: new URL(`${pullUrl(41)}#pullrequestreview-7`),
            kind: "review",
            at: Option.some(DateTime.makeUnsafe("2026-10-04T09:05:00.000Z")),
          }),
          Comment.make({
            url: new URL(`${pullUrl(41)}#discussion_r8`),
            kind: "review-comment",
            at: Option.none(),
          }),
        ],
        outputs: [reviewWalkthrough.ref],
      }),
    ),
  ),
  summary(
    "run-fix",
    42,
    "fix-ci",
    RunState.Canceled.make({ reason: RunState.OperatorCanceled.make() }),
    "2026-10-05T09:00:00.000Z",
    (runId) => [
      attempt(
        runId,
        1,
        "2026-10-05T09:00:00.000Z",
        Option.some(AttemptCanceled.make()),
        Option.some("2026-10-05T09:05:00.000Z"),
      ),
    ],
  ),
  summary(
    "run-fix-again",
    42,
    "fix-ci",
    RunState.Running.make(),
    "2026-10-06T09:00:00.000Z",
    (runId) => [attempt(runId, 1, "2026-10-06T09:01:00.000Z", Option.none(), Option.none())],
    Option.none(),
    Option.some(
      RunAgain.make({
        from: RunId.make("run-fix"),
        requestedBy: Option.some(OperatorLogin.make("PhilDL")),
      }),
    ),
  ),
  summary(
    "run-other",
    50,
    "triage",
    RunState.Succeeded.make(),
    "2026-10-07T09:00:00.000Z",
    () => [],
  ),
];

/** The stores and states that a Task read reads, with the fixture's Items and `fixtureRuns`. */
export const taskReads = (
  requested: Ref.Ref<ReadonlyArray<string>>,
  runEvents: ReadonlyArray<RunEvent> = [],
  inspected?: Ref.Ref<number>,
  fixtureRuns: ReadonlyArray<RunSnapshot> = runs,
  mergeRecords: Layer.Layer<PullRequestMerges> = noMergeRecords,
  fixtureItems: ReadonlyArray<ItemProjection> = items,
) => {
  const reader = Layer.succeed(RunReader)({
    openingRuns: (repo, numbers) =>
      Effect.succeed(
        new Map(
          fixtureRuns.flatMap((run) =>
            Option.toArray(run.step.result).flatMap(({ facts }) =>
              facts.flatMap((fact) =>
                fact._tag === "Issue" && repo === run.repository && numbers.includes(fact.number)
                  ? [[fact.number, summarizeRun(run)] as const]
                  : [],
              ),
            ),
          ),
        ),
      ),
    runForEvent: () => Effect.die("unused"),
    ciFixRuns: () => Effect.succeed(new Map()),
    latestPoolRateLimits: Effect.succeed([]),
    inspect: (id) => {
      const run = fixtureRuns.find(({ run }) => run.id === id);
      const counted = inspected === undefined ? Effect.void : Ref.update(inspected, (n) => n + 1);
      return run === undefined
        ? Effect.fail(RunNotFoundError.make({ runId: id }))
        : counted.pipe(Effect.as(run));
    },
    summary: () => Effect.die("unused"),
    evidence: () => Effect.die("unused"),
    list: () => Effect.succeed([]),
    closed: () => Effect.die("unused"),
    closedSince: () => Effect.die("unused"),
    board: () => Effect.succeed(boardHistory(fixtureRuns.map(summarizeRun))),
    forItems: (keys) =>
      Ref.set(requested, keys).pipe(
        Effect.as(fixtureRuns.filter(({ itemKey }) => keys.includes(itemKey)).map(summarizeRun)),
      ),
    events: (runIds) => Effect.succeed(runEvents.filter(({ runId }) => runIds.includes(runId))),
    revision: Effect.succeedNone,
    transcript: () => Effect.succeed([]),
    attemptsByWorker: Effect.succeed([]),
    sightings: () => Effect.die("A Task reads no Loop sightings"),
  });
  const controls = Layer.succeed(LoopControl)({
    awaitUnpaused: () => Effect.die("unused"),
    isPaused: () => Effect.succeed(false),
    pause: () => Effect.die("unused"),
    unpause: () => Effect.die("unused"),
    states: Effect.succeed([]),
  });
  const itemReader = Layer.succeed(ItemProjectionReader)({
    get: (key) =>
      Effect.succeed(Option.fromNullishOr(fixtureItems.find(({ itemKey }) => itemKey === key))),
    list: () => Effect.succeed(fixtureItems),
    target: (id) => Effect.succeed({ kind: "item", id }),
    unsettled: () => Effect.die("the Task read reads no unsettled items"),
  });
  const labels = Layer.succeed(RepositoryLabelProjectionReader)({
    get: () => Effect.succeedNone,
  });
  return Layer.mergeAll(
    memoryActivityLog(),
    Layer.mock(AttentionAcknowledgements)({
      list: Effect.succeed([]),
      prune: () => Effect.void,
    }),
    noCycleBudgets,
    noEffectApplications,
    reader,
    controls,
    itemReader,
    labels,
    sourceReportsLayer(),
    celWithSources,
    WorkerStatus.idle,
    UnconfirmedStops.empty,
    mergeRecords,
    catalogPools,
  );
};

export const taskObservation = OperatorObservation.layer.pipe(
  Layer.provide(memoryWalkthroughReviewStoreLayer),
  Layer.provide(configurationLayer),
);

export const observation = (
  requested: Ref.Ref<ReadonlyArray<string>>,
  runEvents: ReadonlyArray<RunEvent> = [],
  inspected?: Ref.Ref<number>,
  outputs: Layer.Layer<StepOutputStore> = noStepOutputs,
  fixtureRuns: ReadonlyArray<RunSnapshot> = runs,
  fixtureItems: ReadonlyArray<ItemProjection> = items,
) =>
  taskObservation.pipe(
    Layer.provide(
      taskReads(requested, runEvents, inspected, fixtureRuns, noMergeRecords, fixtureItems),
    ),
    Layer.provideMerge(outputs),
  );

const readTaskWith =
  <A, E>(
    read: (
      operator: OperatorObservation["Service"],
      project: RepositoryName,
      item: GitHubItemNumber,
    ) => Effect.Effect<A, E>,
  ) =>
  (
    number: number,
    project: RepositoryName = repository,
    runEvents: ReadonlyArray<RunEvent> = [],
    loaded?: LoadedInstance,
    fixtureItems: ReadonlyArray<ItemProjection> = items,
  ) =>
    Effect.gen(function* () {
      const fixtureInstance = loaded ?? (yield* instance);
      const requested = yield* Ref.make<ReadonlyArray<string>>([]);
      const inspected = yield* Ref.make(0);
      const task = yield* Effect.gen(function* () {
        const operator = yield* OperatorObservation;
        return yield* read(operator, project, GitHubItemNumber.make(number));
      }).pipe(
        Effect.provide(
          observation(requested, runEvents, inspected, noStepOutputs, runs, fixtureItems).pipe(
            Layer.provide(fixedInstanceLayer(fixtureInstance)),
          ),
        ),
      );
      return { task, inspected: yield* Ref.get(inspected) };
    });

/** Reads the task of item `number` with every run's results. */
export const readTask = readTaskWith((operator, project, item) => operator.task(project, item));

/** Reads the summary of the task of item `number`. */
export const readTaskSummary = readTaskWith((operator, project, item) =>
  operator.taskSummary(project, item),
);
