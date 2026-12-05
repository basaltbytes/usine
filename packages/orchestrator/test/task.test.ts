import { noLoopLabelRecords } from "./support/loop-labels.ts";
import { noStepOutputs, succeededStepOutputs } from "./support/step-outputs.ts";
import { gunzipSync } from "node:zlib";
import {
  StepOutput,
  StepOutputName,
  StepOutputSha256,
  StepOutputType,
} from "@usine/core/step/output";
import { StepOutputContext, StepOutputStore } from "@usine/engine/step-outputs";
import { GitHubUserId, ProjectScope, RequestPermissions, RoleBinding } from "@usine/core/access";
import { ProjectId } from "@usine/core/project";
import { NodeServices } from "@effect/platform-node";
import { harvestFacts } from "@usine/core/step/harvest";
import { jsonKey } from "@usine/core/json-key";
import { AttemptWindows } from "@usine/core/attempt";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { boardHistory } from "./support/run-reader.ts";
import { configurationLayer } from "./support/configuration.ts";
import { fixedInstanceLayer } from "./support/current-instance.ts";
import { AttentionAcknowledgements } from "@usine/engine/attention";
import { assert, describe, it } from "@effect/vitest";
import { UsineConfig } from "@usine/config/factory";
import { LoadedInstance } from "@usine/config/instance";
import { Agent, AgentName, AgentPersona } from "@usine/core/agent";
import { Harness, BrainSpec, ModelId } from "@usine/core/agent/brain";
import { Attempt, AttemptId, AttemptNumber, AttemptTask } from "@usine/core/attempt";
import { AgentFailure } from "@usine/core/attempt/failure";
import {
  AttemptAwaitingCi,
  AttemptCanceled,
  AttemptFailed,
  AttemptSucceeded,
} from "@usine/core/attempt/outcome";
import { CiHandoff } from "@usine/core/ci";
import { DedupKey, Event, EventId } from "@usine/core/event";
import { ItemNumber } from "@usine/core/item";
import { LoopName } from "@usine/core/loop";
import { OperatorLogin } from "@usine/core/operator";
import { CommitSha, RepositoryName, RepositoryRevision } from "@usine/core/repository";
import { Run, RunId } from "@usine/core/run";
import { RunAgain } from "@usine/core/run/again";
import * as RunState from "@usine/core/run/state";
import { Step, StepName } from "@usine/core/step";
import { Comment, Commit, PullRequest, StepResult } from "@usine/core/step/result";
import { WorkerName } from "@usine/core/worker";
import {
  ItemContentHash,
  ItemProjection,
  ItemProjectionReader,
  ItemProjectionSource,
} from "@usine/engine/item-projection";
import { RunNotFoundError, UnconfirmedStops } from "@usine/engine/engine";
import { LoopControl } from "@usine/engine/loop-control";
import { RepositoryLabelProjectionReader } from "@usine/engine/repository-label-projection";
import { RunEvent, RunReader, RunSnapshot, summarizeRun } from "@usine/engine/run-reader";
import { DateTime, Effect, FileSystem, Layer, Option, Path, Ref, Schema } from "effect";
import { harvestedAttemptChanges } from "../src/operator/task-changes.ts";
import { OperatorObservation } from "../src/operator/operator.ts";
import { ItemEntryCursor } from "../src/operator/item.ts";
import type { TaskReadDepth } from "../src/operator/task/view.ts";
import { PollingTriggers } from "../src/polling-triggers.ts";
import { gitHubItemKey } from "../src/polling/repository-sync.ts";
import { ScheduleTriggers } from "../src/schedule-triggers.ts";
import { WorkerStatus } from "../src/worker-status.ts";
import { MarcbachmannCelLayer } from "@usine/expression/marcbachmann-cel";
import { noCycleBudgets } from "./support/polling.ts";
import { catalogPools } from "./support/pools.ts";

const repository = RepositoryName.make("basaltbytes/usine");
const brain = BrainSpec.make({
  harness: Harness.make("codex"),
  model: ModelId.make("gpt-5.6-sol"),
  effort: "high",
});
const developer = Agent.make({
  name: AgentName.make("developer"),
  brain,
  persona: AgentPersona.make("Build it."),
});

const config = Schema.decodeEffect(UsineConfig)({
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

const at = (iso: string) => DateTime.makeUnsafe(iso);
const pullUrl = (number: number) => `https://github.com/${repository}/pull/${number}`;

const issue = (number: number, title: string, closingPullRequests: ReadonlyArray<number> = []) =>
  ItemProjection.make({
    itemKey: gitHubItemKey(repository, number),
    repository,
    source: ItemProjectionSource.make("issue"),
    number: ItemNumber.make(number),
    contentHash: ItemContentHash.make(`issue-${number}`),
    payload: {
      number,
      title,
      body: "",
      url: `https://github.com/${repository}/issues/${number}`,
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
          url: pullUrl(pr),
        })),
      },
    },
  });

const pullRequest = (
  number: number,
  title: string,
  state: { readonly merged: boolean; readonly mergeable: string },
) =>
  ItemProjection.make({
    itemKey: gitHubItemKey(repository, number),
    repository,
    source: ItemProjectionSource.make("pr"),
    number: ItemNumber.make(number),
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

const attempt = (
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

const summary = (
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
  });
};

const succeeded = Option.some(AttemptSucceeded.make());

const walkthrough = (commit: string, title: string) => {
  const content = { format: 1, title };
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
const planWalkthrough = walkthrough("b", "Plan");
/** The review Run's walkthrough, of the head of PR #41. */
const reviewWalkthrough = walkthrough("a", "Review");

/**
 * Issue #40 with PR #41, linked by the plan Run's result, and PR #42, linked by the issue's closing
 * reference. Issue #50 has no links.
 */
const items = [
  pullRequest(42, "Fix the flaky reader test", { merged: false, mergeable: "CONFLICTING" }),
  pullRequest(41, "Plan the reader rework", { merged: true, mergeable: "UNKNOWN" }),
  issue(50, "Unrelated issue"),
  issue(40, "Rework the reader", [42]),
];

const runs = [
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

const observation = (
  requested: Ref.Ref<ReadonlyArray<string>>,
  runEvents: ReadonlyArray<RunEvent> = [],
  inspected?: Ref.Ref<number>,
  outputs: Layer.Layer<StepOutputStore> = noStepOutputs,
) => {
  const reader = Layer.succeed(RunReader)({
    runForEvent: () => Effect.die("unused"),
    ciFixRuns: () => Effect.succeed(new Map()),
    latestPoolRateLimits: Effect.succeed([]),
    inspect: (id) => {
      const run = runs.find(({ run }) => run.id === id);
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
    board: () => Effect.succeed(boardHistory(runs.map(summarizeRun))),
    forItems: (keys) =>
      Ref.set(requested, keys).pipe(
        Effect.as(runs.filter(({ itemKey }) => keys.includes(itemKey)).map(summarizeRun)),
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
      Effect.succeed(Option.fromNullishOr(items.find(({ itemKey }) => itemKey === key))),
    list: () => Effect.succeed(items),
    openIssues: () => Effect.die("the Task read does not check open issues"),
  });
  const labels = Layer.succeed(RepositoryLabelProjectionReader)({
    get: () => Effect.succeedNone,
  });
  const polling = Layer.succeed(PollingTriggers)({
    lastHint: Effect.succeedNone,
    hint: () => Effect.die("unused"),
    poll: () => Effect.die("unused"),
    run: () => Effect.never,
    latest: Effect.succeedNone,
  });
  const schedules = Layer.succeed(ScheduleTriggers)({
    tick: () => Effect.die("unused"),
    run: () => Effect.never,
    latest: Effect.succeedNone,
  });
  return OperatorObservation.layer.pipe(
    Layer.provide(catalogPools),
    Layer.provide(configurationLayer),
    Layer.provide(
      Layer.mock(AttentionAcknowledgements)({
        list: Effect.succeed([]),
        prune: () => Effect.void,
      }),
    ),
    Layer.provide(
      Layer.mergeAll(
        noCycleBudgets,
        noLoopLabelRecords,
        reader,
        controls,
        itemReader,
        labels,
        polling,
        schedules,
        MarcbachmannCelLayer,
        WorkerStatus.idle,
        UnconfirmedStops.empty,
      ),
    ),
    Layer.provideMerge(outputs),
  );
};

const readTask = (
  number: number,
  project: RepositoryName = repository,
  runEvents: ReadonlyArray<RunEvent> = [],
  loaded?: LoadedInstance,
  depth: TaskReadDepth = "results",
) =>
  Effect.gen(function* () {
    const fixtureInstance = loaded ?? (yield* instance);
    const requested = yield* Ref.make<ReadonlyArray<string>>([]);
    const inspected = yield* Ref.make(0);
    const task = yield* Effect.gen(function* () {
      const operator = yield* OperatorObservation;
      return yield* operator.task(project, ItemNumber.make(number), depth);
    }).pipe(
      Effect.provide(
        observation(requested, runEvents, inspected).pipe(
          Layer.provide(fixedInstanceLayer(fixtureInstance)),
        ),
      ),
    );
    return { task, requested: yield* Ref.get(requested), inspected: yield* Ref.get(inspected) };
  });

describe("Task summary", () => {
  it.effect("reads the Runs without reading their results, comments, or commit ranges", () =>
    Effect.gen(function* () {
      const results = yield* readTask(40);
      const summary = yield* readTask(40, repository, [], undefined, "summary");
      assert.strictEqual(results.inspected, results.task.runs.length);
      assert.strictEqual(summary.inspected, 0);
      assert.deepStrictEqual(summary.task.runs, results.task.runs);
      assert.strictEqual(summary.task.runsTotal, results.task.runs.length);
      assert.isUndefined(summary.task.comments);
      assert.isUndefined(summary.task.attemptChanges);
      assert.isUndefined(summary.task.runLanes);
      assert.isNotEmpty(results.task.comments ?? []);
    }),
  );
});

describe("Item read", () => {
  it.effect("reads a board Item's stored text and refuses an Item that isn't on the Board", () =>
    Effect.gen(function* () {
      const fixtureInstance = yield* instance;
      const requested = yield* Ref.make<ReadonlyArray<string>>([]);
      yield* Effect.gen(function* () {
        const operator = yield* OperatorObservation;
        const start = ItemEntryCursor.make({ entry: 0, offset: 0 });
        const item = yield* operator.item(repository, ItemNumber.make(41), start);
        assert.strictEqual(item.kind, "pr");
        assert.strictEqual(item.state, "pr-merged");
        assert.deepStrictEqual(
          item.entries.map(({ entry, kind }) => [entry, kind]),
          [[0, "body"]],
        );
        assert.isNull(item.next);
        const missing = yield* operator
          .item(repository, ItemNumber.make(9_999), start)
          .pipe(Effect.flip);
        assert.strictEqual(missing._tag, "BoardItemNotFoundError");
      }).pipe(
        Effect.provide(
          observation(requested).pipe(Layer.provide(fixedInstanceLayer(fixtureInstance))),
        ),
      );
    }),
  );
});

describe("Task view", () => {
  it.effect("names the lane each Run was triggered from, as stored or by its Event's labels", () =>
    Effect.gen(function* () {
      const { task } = yield* readTask(40);
      const lanes = new Map((task.runLanes ?? []).map(({ runId, lane }) => [runId, lane]));
      assert.deepStrictEqual(
        [...lanes.keys()],
        task.runs.map(({ id }) => id),
      );
      // A stored lane name stays after the lane is renamed: the Event's label is now in "Ready".
      assert.strictEqual(lanes.get(RunId.make("run-dev")), "Old name");
      // An Event recorded before lanes were stored takes the current lane that has one of its
      // labels. Label names match without regard to case, as on GitHub.
      assert.strictEqual(lanes.get(RunId.make("run-plan")), "Ready");
      // An Event without labels, such as a schedule tick, has no lane.
      assert.strictEqual(lanes.get(RunId.make("run-fix")), null);
    }),
  );

  it.effect("joins an issue and its two pull requests with every Run on them, newest first", () =>
    Effect.gen(function* () {
      const { task, requested } = yield* readTask(40);
      assert.strictEqual(task.number, 40);
      assert.strictEqual(task.title, "Rework the reader");
      assert.strictEqual(
        task.items.find(({ number }) => number === 41)?.pullRequest?.head,
        "a".repeat(40),
      );
      assert.strictEqual(
        task.items.find(({ number }) => number === 41)?.pullRequest?.base,
        "c".repeat(40),
      );
      assert.deepStrictEqual(
        (task.attemptChanges ?? []).map(({ runId, attemptId, pullRequest, base, head }) => ({
          runId,
          attemptId,
          pullRequest,
          base,
          head,
        })),
        [
          {
            runId: "run-plan",
            attemptId: "run-plan/2",
            pullRequest: 41,
            base: "c".repeat(40),
            head: "a".repeat(40),
          },
        ],
      );
      assert.deepStrictEqual(
        task.items.map(({ kind, number, state, conflicting }) => [
          kind,
          number,
          state,
          conflicting,
        ]),
        [
          ["issue", 40, "issue-open", false],
          ["pr", 41, "pr-merged", false],
          ["pr", 42, "pr-open", true],
        ],
      );
      // The open Run on #42 puts the Task in the lane its pull request routes to.
      assert.strictEqual(task.current, gitHubItemKey(repository, 42));
      assert.strictEqual(task.lane.name, "In review");
      assert.deepStrictEqual(
        task.runs.map(({ id, state }) => [id, state]),
        [
          ["run-fix-again", "Running"],
          ["run-fix", "Canceled"],
          ["run-review", "Succeeded"],
          ["run-dev", "Failed"],
          ["run-plan", "Succeeded"],
        ],
      );
      assert.strictEqual(task.runs[0]?.runAgain?.from, "run-fix");
      assert.isTrue(task.needsYou);
      // A comment has GitHub's time if the harvest recorded one, and always its Attempt's end; a
      // Run's comments are newest first by the time they have.
      assert.deepStrictEqual(
        (task.comments ?? []).map(({ runId, kind, postedAt, attemptEndedAt }) => [
          runId,
          kind,
          postedAt,
          attemptEndedAt,
        ]),
        [
          ["run-review", "review-comment", null, "2026-10-04T09:12:00.000Z"],
          ["run-review", "review", "2026-10-04T09:05:00.000Z", "2026-10-04T09:12:00.000Z"],
          ["run-dev", "issue-comment", "2026-10-03T10:10:00.000Z", "2026-10-03T10:30:00.000Z"],
          ["run-plan", "issue-comment", null, "2026-10-02T09:20:00.000Z"],
        ],
      );
      // Run histories come from every Item the Board considers, not the overview's recent window.
      assert.strictEqual(requested.length, items.length);
    }),
  );

  it.effect(
    "compares a merge of main from the checkout base rather than the first harvested parent",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "usine-attempt-range-" });
        const git = (...args: Array<string>) =>
          spawner
            .string(ChildProcess.make("git", args, { cwd: directory }))
            .pipe(Effect.map((text) => text.trim()));
        yield* git("init", "-b", "main");
        yield* git("config", "user.name", "Test");
        yield* git("config", "user.email", "test@example.com");
        yield* git("commit", "--allow-empty", "-m", "Common ancestor");
        yield* git("checkout", "-b", "feature");
        yield* fs.writeFileString(path.join(directory, "previous-round.txt"), "Previous PR work\n");
        yield* git("add", ".");
        yield* git("commit", "-m", "Previous round");
        const baseOutput = yield* git("rev-parse", "HEAD");
        const base = CommitSha.make(baseOutput);
        yield* git("checkout", "main");
        yield* fs.writeFileString(path.join(directory, "main-update.txt"), "Main update\n");
        yield* git("add", ".");
        yield* git("commit", "-m", "Main update");
        const mainOutput = yield* git("rev-parse", "HEAD");
        const main = CommitSha.make(mainOutput);
        yield* git("checkout", "feature");
        yield* git("merge", "--no-ff", "main", "-m", "Merge main");
        const headOutput = yield* git("rev-parse", "HEAD");
        const head = CommitSha.make(headOutput);
        const { facts } = yield* harvestFacts(
          {
            attemptId: AttemptId.make("run-plan/2"),
            repository,
            baseCommit: base,
            revision: RepositoryRevision.make("feature"),
            payload: {},
            preparedAt: Option.none(),
            botLogin: Option.none(),
            agent: developer,
            requiresCi: false,
          },
          (command, args) =>
            command === "git"
              ? args[0] === "ls-remote"
                ? Effect.succeed([`${head}\trefs/heads/feature`])
                : git(...args).pipe(Effect.map((text) => text.split("\n")))
              : Effect.succeed([
                  jsonKey([
                    [
                      {
                        number: 41,
                        html_url: pullUrl(41),
                        state: "open",
                        merged_at: null,
                        head: { sha: head, ref: "feature", repo: { id: 1, full_name: repository } },
                        base: { repo: { id: 1 } },
                      },
                    ],
                  ]),
                ]),
          Effect.succeed(AttemptWindows.make({ own: Option.none(), overlapping: [] })),
        );
        assert.deepStrictEqual(
          facts.flatMap((fact) => (fact._tag === "Commit" ? [fact.sha] : [])).slice(0, 1),
          [main],
        );
        const snapshot = summary(
          "run-plan",
          40,
          "plan",
          RunState.Succeeded.make(),
          "2026-10-02T09:00:00Z",
          (runId) => [
            attempt(
              runId,
              2,
              "2026-10-02T09:00:00Z",
              succeeded,
              Option.some("2026-10-02T09:20:00Z"),
            ),
          ],
          Option.some(StepResult.make({ message: "Merged main", facts })),
        );
        const changes = harvestedAttemptChanges(snapshot);
        assert.strictEqual(changes[0]?.base, base);
        assert.strictEqual(changes[0]?.head, head);
        const files = yield* git("diff", "--name-only", `${base}...${head}`);
        assert.strictEqual(files, "main-update.txt");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("preserves recorded attempt changes after CI settles as Failed and a retry", () =>
    Effect.sync(() => {
      const outcome = AttemptFailed.make({ failure: AgentFailure.make({ message: "CI failed" }) });
      const original = runs[0];
      assert(original !== undefined);
      assert(Option.isSome(original.step.result));
      const producerId = AttemptId.make("run-plan/2");
      const result = StepResult.make({
        ...original.step.result.value,
        attemptId: Option.some(producerId),
      });
      const waiting = RunSnapshot.make({
        ...original,
        run: Run.make({
          ...original.run,
          state: RunState.AwaitingCi.make({
            handoff: CiHandoff.make({
              pullRequest: ItemNumber.make(41),
              head: CommitSha.make("a".repeat(40)),
              fixLoop: LoopName.make("fix-ci"),
              timeoutSeconds: 1800,
              onGreen: [],
              loopLabels: "recorded",
            }),
          }),
        }),
        step: Step.make({ ...original.step, result: Option.some(result) }),
        attempts: original.attempts.map((attempt) =>
          attempt.id === producerId
            ? Attempt.make({
                ...attempt,
                outcome: Option.some(AttemptAwaitingCi.make()),
                result: Option.some(result),
              })
            : attempt,
        ),
      });
      const expected = harvestedAttemptChanges(waiting);
      assert.strictEqual(expected[0]?.attemptId, producerId);
      const settled = RunSnapshot.make({
        ...waiting,
        run: Run.make({
          ...waiting.run,
          state: RunState.Failed.make(),
        }),
        attempts: waiting.attempts.map((attempt) =>
          attempt.id === producerId
            ? Attempt.make({ ...attempt, outcome: Option.some(outcome) })
            : attempt,
        ),
      });
      assert.deepStrictEqual(harvestedAttemptChanges(settled), expected);
      const retrying = RunSnapshot.make({
        ...settled,
        run: Run.make({ ...settled.run, state: RunState.Running.make() }),
        attempts: [
          ...settled.attempts,
          attempt(original.run.id, 3, "2026-10-02T10:00:00Z", Option.none(), Option.none()),
        ],
      });
      assert.deepStrictEqual(harvestedAttemptChanges(retrying), expected);
      const nextBase = CommitSha.make("a".repeat(40));
      const nextHead = CommitSha.make("b".repeat(40));
      const nextResult = StepResult.make({
        message: "Retry succeeded",
        facts: [
          PullRequest.make({
            number: 41,
            url: new URL(pullUrl(41)),
            base: Option.some(nextBase),
            head: Option.some(nextHead),
          }),
        ],
      });
      const completed = RunSnapshot.make({
        ...retrying,
        run: Run.make({ ...retrying.run, state: RunState.Succeeded.make() }),
        step: Step.make({ ...retrying.step, result: Option.some(nextResult) }),
        attempts: retrying.attempts.map((attempt) =>
          attempt.number === 3
            ? Attempt.make({ ...attempt, outcome: succeeded, result: Option.some(nextResult) })
            : attempt,
        ),
      });
      const changes = harvestedAttemptChanges(completed);
      assert.deepStrictEqual(changes.slice(0, 1), expected);
      assert.strictEqual(changes.length, 2);
      assert.strictEqual(changes[1]?.number, 3);
      assert.strictEqual(changes[1]?.base, nextBase);
      assert.strictEqual(changes[1]?.head, nextHead);
    }),
  );

  it.effect("refuses an Item outside the Board and a repository that is not a Project", () =>
    Effect.gen(function* () {
      const missing = yield* Effect.flip(readTask(99));
      assert.strictEqual(missing._tag, "BoardItemNotFoundError");
      const elsewhere = yield* Effect.flip(readTask(40, RepositoryName.make("someone/else")));
      assert.strictEqual(elsewhere._tag, "BoardProjectNotFoundError");
    }),
  );
});

const storeOutput = (runId: string, item: number, output: StepOutput) =>
  Effect.flatMap(StepOutputStore, (store) =>
    store.write(
      StepOutputContext.make({
        attemptId: AttemptId.make(`${runId}/${runId === "run-plan" ? 2 : 1}`),
        runId: RunId.make(runId),
        stepName: StepName.make("run"),
        repository,
        itemNumber: Option.some(ItemNumber.make(item)),
      }),
      [output],
    ),
  );

/** The fixture instance with the repository in Project `alpha`, and a second Project `beta`. */
const projectsInstance = Effect.gen(function* () {
  const fixtureInstance = yield* instance;
  const projectConfig = yield* Schema.decodeEffect(UsineConfig)({
    version: 2,
    repos: [{ name: repository }, { name: "acme/hidden" }],
    projects: [
      { id: "alpha", name: "Alpha", repositories: [repository] },
      { id: "beta", name: "Beta", repositories: ["acme/hidden"] },
    ],
  });
  return LoadedInstance.make({ ...fixtureInstance, config: projectConfig });
});

const viewerOf = (project: string) =>
  RoleBinding.make({
    name: `${project}-viewer`,
    member: GitHubUserId.make(1),
    role: "viewer",
    scope: ProjectScope.make({ project: ProjectId.make(project) }),
  }).permissions;

describe("Step outputs", () => {
  it.effect("lists a Task's outputs without their content, and marks those behind the head", () =>
    Effect.gen(function* () {
      const fixtureInstance = yield* instance;
      const requested = yield* Ref.make<ReadonlyArray<string>>([]);
      yield* Effect.gen(function* () {
        const operator = yield* OperatorObservation;
        yield* storeOutput("run-plan", 40, planWalkthrough);
        yield* storeOutput("run-review", 41, reviewWalkthrough);
        const task = yield* operator.task(repository, ItemNumber.make(40), "results");
        assert.deepStrictEqual(
          (task.outputs ?? []).map(({ runId, item, pullRequest, commit, stale }) => ({
            runId: String(runId),
            item: Number(item),
            pullRequest: Number(pullRequest),
            commit: String(commit),
            stale,
          })),
          [
            // The review Run ran on PR #41 at its head.
            {
              runId: "run-review",
              item: 41,
              pullRequest: 41,
              commit: "a".repeat(40),
              stale: false,
            },
            // The plan Run ran on issue #40, and its Attempt pushed PR #41, whose head moved on.
            { runId: "run-plan", item: 40, pullRequest: 41, commit: "b".repeat(40), stale: true },
          ],
        );
        assert.strictEqual(task.outputs?.[0]?.size, reviewWalkthrough.size);
        const summary = yield* operator.task(repository, ItemNumber.make(40), "summary");
        assert.isUndefined(summary.outputs);

        // A larger output adds no bytes to the task, apart from the digits of its size.
        const size = 100_002;
        yield* storeOutput(
          "run-review",
          41,
          StepOutput.make({ ...reviewWalkthrough, content: "x".repeat(100_000), size }),
        );
        const grown = yield* operator.task(repository, ItemNumber.make(40), "results");
        assert.strictEqual(
          jsonKey(grown).length - jsonKey(task).length,
          String(size).length - String(reviewWalkthrough.size).length,
        );
      }).pipe(
        Effect.provide(
          observation(requested, [], undefined, succeededStepOutputs).pipe(
            Layer.provide(fixedInstanceLayer(fixtureInstance)),
          ),
        ),
      );
    }),
  );

  it.effect("reads a Run's output body, and answers not found to a viewer of another Project", () =>
    Effect.gen(function* () {
      const loaded = yield* projectsInstance;
      const requested = yield* Ref.make<ReadonlyArray<string>>([]);
      yield* Effect.gen(function* () {
        const operator = yield* OperatorObservation;
        yield* storeOutput("run-review", 41, reviewWalkthrough);
        const name = reviewWalkthrough.name;
        const read = yield* operator
          .runOutput(RunId.make("run-review"), name)
          .pipe(Effect.provideService(RequestPermissions, viewerOf("alpha")));
        assert.strictEqual(read.output.sha256, reviewWalkthrough.sha256);
        assert.strictEqual(
          gunzipSync(read.gzip).toString("utf8"),
          jsonKey(reviewWalkthrough.content),
        );

        const refusals = yield* Effect.forEach(
          [
            // A viewer of another Project can't tell the Run exists.
            ["run-review", name, viewerOf("beta")],
            ["run-missing", name, viewerOf("alpha")],
            ["run-review", StepOutputName.make("other"), viewerOf("alpha")],
            // The plan Run's result names an output that was never stored.
            ["run-plan", name, viewerOf("alpha")],
          ] as const,
          ([runId, output, grants]) =>
            operator.runOutput(RunId.make(runId), output).pipe(
              Effect.provideService(RequestPermissions, grants),
              Effect.flip,
              Effect.map((error) => error._tag),
            ),
        );
        assert.deepStrictEqual(refusals, [
          "StepOutputNotFoundError",
          "StepOutputNotFoundError",
          "StepOutputNotFoundError",
          "StepOutputNotFoundError",
        ]);
      }).pipe(
        Effect.provide(
          observation(requested, [], undefined, succeededStepOutputs).pipe(
            Layer.provide(fixedInstanceLayer(loaded)),
          ),
        ),
      );
    }),
  );
});
