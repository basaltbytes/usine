import { ObservedCheckName } from "@usine/core/check-run";
import { FactoryDepth } from "@usine/core/factory-event";
import { gitHubLabelHandler } from "@usine/plugin-github";
import { GITHUB_LABELS } from "@usine/core/effect";
import { rawItemRef } from "@usine/core/item";
import { itemProjectionReaderLayer, unmovedBaseRefHead } from "./polling.ts";
import { gitHubPluginName } from "@usine/github/items";
import { LoopEffects } from "@usine/engine/effects";
import { jsonKey } from "@usine/core/json-key";
import { assert } from "@effect/vitest";
import { AgentFile } from "@usine/config/agent";
import { UsineConfig } from "@usine/config/factory";
import { LoadedInstance } from "@usine/config/instance";
import { LoopFile, LoopLabels, PromptTemplate } from "@usine/config/loop";
import { ConfigParser } from "@usine/config/parser";
import { Trigger } from "@usine/config/stream";
import { AgentName, AgentPersona } from "@usine/core/agent";
import { Effort, Harness, ModelId } from "@usine/core/agent/brain";
import { AttemptTask } from "@usine/core/attempt";
import { CiPolicy, WorkflowRerun, WorkflowRunFacts, WorkflowRunId } from "@usine/core/ci";
import { CycleGeneration, CycleLimit } from "@usine/core/cycle-budget";
import { DedupKey } from "@usine/core/event";
import { InstanceDirectory } from "@usine/core/instance";
import { GitHubLabelName } from "@usine/core/label";
import { LoopGreenLabels, LoopName } from "@usine/core/loop";
import { CommitSha, RepositoryName, RepositoryRevision } from "@usine/core/repository";
import type { RunId } from "@usine/core/run";
import { StepName } from "@usine/core/step";
import { PullRequest, StepCompletion, StepResult } from "@usine/core/step/result";
import { WorkerName } from "@usine/core/worker";
import { RunEngine } from "@usine/engine/engine";
import type { RunSnapshot } from "@usine/engine/run-reader";
import { layer as engineLayer } from "@usine/engine/local-sqlite";
import { type StepExecution, StepExecutor } from "@usine/engine/step-executor";
import { ExpressionEngine, Source } from "@usine/expression/expression-engine";
import {
  ActionsJobRef,
  CheckFailureEvidence,
  CheckSnapshot,
  FailedCheck,
  GitHubChecks,
  HeadWorkflowRunState,
  PendingCheck,
  PendingCheckReport,
  UnfinishedCheck,
  WorkflowJob,
  WorkflowJobId,
} from "@usine/github/checks";
import { GitHubItemWriter, type ItemLabelMutation } from "@usine/github/item-writer";
import { GitHubApiError, GitHubRateLimitError } from "@usine/github/github-app";
import {
  ChangedPullRequest,
  ContentHash,
  GitHubPolling,
  GitHubItemNotFoundError,
  PullRequestPayload,
  PullRequestSnapshot,
  RepositoryChanges,
  RepositoryNotModified,
  RepositoryLabelCatalog,
} from "@usine/github/polling";
import {
  Clock,
  DateTime,
  Deferred,
  Effect,
  FileSystem,
  Layer,
  Option,
  Ref,
  Schedule,
  Schema,
} from "effect";
import { TestClock } from "effect/testing";
import { sqliteTempDirectory } from "../../../../tooling/test/sqlite.mts";
import { triggerConditionLayer } from "../../src/trigger-condition.ts";
import { gitHubSourcesLayer } from "./sources.ts";
import { gitHubPlugin } from "@usine/plugin-github";
import { fixedInstance } from "./current-instance.ts";
import { CurrentInstance } from "../../src/current-instance/current-instance.ts";
import { CiMonitor } from "../../src/ci/ci.ts";
import { CiFixRecheck } from "../../src/ci/fix-recheck.ts";
import { noApprovalNotes } from "../../src/approval.ts";
import { triggerSubmission } from "../../src/trigger-submission.ts";
import { GitHubItemNumber, gitHubItemKey } from "@usine/github/item";
import { catalogPools } from "./pools.ts";
import { appIdentityKind } from "./github-app.ts";
import { celWithStreams, pullRequestStream } from "./streams.ts";

export const repository = RepositoryName.make("basaltbytes/usine");
export const base = CommitSha.make("d".repeat(40));
export const head = CommitSha.make("a".repeat(40));
// The CI run on #1193 whose gate job failed because the jobs it needs stayed queued.
export const gateRunId = WorkflowRunId.make(43098104121);
export const jobRef = (runId: WorkflowRunId, jobId: number) =>
  ActionsJobRef.make({ runId, jobId: WorkflowJobId.make(jobId) });
export const gateJob = jobRef(gateRunId, 9001);
export const job = (
  id: number,
  name: string,
  status: string,
  conclusion?: string,
  needs: ReadonlyArray<number> = [],
) =>
  WorkflowJob.make({
    id: WorkflowJobId.make(id),
    name,
    status,
    conclusion: Option.fromUndefinedOr(conclusion),
    needs: needs.map((need) => WorkflowJobId.make(need)),
  });
// The jobs of CI run 43098104121 on 2026-11-11: the gate job failed because the jobs it needs
// stayed queued after GitHub Actions stalled.
export const gateJobs = [
  job(gateJob.jobId, "ci", "completed", "failure", [9002, 9003, 9004]),
  job(9002, "static", "queued"),
  job(9003, "test (rest)", "queued"),
  job(9004, "test (web)", "completed", "success"),
];
// The jobs of attempt 1 of CI run 51730635719 on 2026-12-25: a monitor job canceled the run because
// two jobs had no runner, and the gate job, which needs them but not the monitor, failed.
export const canceledJobs = [
  job(9002, "test (engine)", "completed", "cancelled"),
  job(9003, "test (server)", "completed", "cancelled"),
  job(9004, "monitor", "completed", "cancelled"),
  job(9005, "latency", "completed", "skipped"),
  job(gateJob.jobId, "ci", "completed", "failure", [9002, 9003, 9005]),
];

export const failedCheck = (name: string, actionsJob?: ActionsJobRef) =>
  FailedCheck.make({
    name: ObservedCheckName.make(name),
    actionsJob: Option.fromNullishOr(actionsJob),
  });
export const failedStatus = (name: string, state: "failure" | "error") =>
  FailedCheck.make({ name: ObservedCheckName.make(name), commitStatus: Option.some(state) });
export const agent = AgentFile.make({
  name: AgentName.make("developer"),
  harness: Harness.make("codex"),
  model: ModelId.make("gpt-6.1-sol"),
  options: { effort: Effort.make("high") },
  persona: AgentPersona.make("Implement changes."),
});
export const loop = LoopFile.make({
  name: LoopName.make("fix"),
  maxCycles: CycleLimit.make(2),
  trigger: Trigger.make({ on: pullRequestStream.name, if: Source.make("false") }),
  selector: Option.none(),
  approval: "none",
  step: StepName.make("run"),
  agent: agent.name,
  body: PromptTemplate.make("Fix the failing checks."),
});
export const instance = Effect.gen(function* () {
  const decodedValue1 = yield* Schema.decodeEffect(UsineConfig)({
    version: 1,
    repos: [
      { name: repository, lanes: [{ name: "In review", sources: [{ label: "in-review" }] }] },
    ],
  });
  return LoadedInstance.make({
    config: decodedValue1,
    agents: [agent],
    invalidAgents: [],
    loops: [loop],
    quarantinedLoops: [],
    warnings: [],
  });
});
export const payload = Schema.decodeEffect(PullRequestPayload)({
  number: 815,
  title: "Change",
  body: "",
  url: `https://github.com/${repository}/pull/815`,
  state: "OPEN",
  isDraft: false,
  merged: false,
  createdAt: "2026-11-01T00:00:00Z",
  updatedAt: "2026-11-01T00:00:00Z",
  mergedAt: null,
  author: null,
  baseRefName: "main",
  headRefName: "change",
  headRefOid: head,
  additions: 1,
  deletions: 0,
  changedFiles: 1,
  reviewDecision: null,
  statusCheckRollup: { state: "FAILURE" },
  labels: { totalCount: 1, nodes: [{ name: "in-review" }] },
  reviewRequests: { totalCount: 0, nodes: [] },
  reviews: { totalCount: 0, nodes: [] },
  comments: { totalCount: 0, nodes: [] },
  closingIssuesReferences: { totalCount: 0, nodes: [] },
  reviewThreads: { totalCount: 0, nodes: [] },
});

// The development loop's labels for a passed CI, which change the item that started its run.
export const developmentGreen = LoopGreenLabels.make({
  add: [GitHubLabelName.make("implemented")],
  remove: [GitHubLabelName.make("agent-in-progress")],
});

/** Returns `labels.on_green` with `green`, which a loop with a CI policy declares. */
export const greenLabels = (green: LoopGreenLabels = LoopGreenLabels.make({})) =>
  Option.some(LoopLabels.make({ onGreen: Option.some(green) }));

export const scenario = Effect.fn("test.ciScenario")(function* (
  timeoutSeconds: number,
  configured: LoadedInstance | undefined = undefined,
  fixCompletion:
    | Effect.Effect<StepResult>
    | ((execution: StepExecution) => Effect.Effect<StepResult>) = Effect.succeed(
    StepResult.make({ message: "Fixed", facts: [] }),
  ),
  report: "handoff" | "prose" = "handoff",
  green: Readonly<Record<string, LoopGreenLabels>> = { development: developmentGreen },
  sources: typeof gitHubSourcesLayer = gitHubSourcesLayer,
) {
  const fixtureInstance = yield* instance;
  const fixturePayload = yield* payload;
  const selectedInstance = configured ?? fixtureInstance;
  const fs = yield* FileSystem.FileSystem;
  const currentDirectory = yield* fs.makeTempDirectoryScoped({
    directory: sqliteTempDirectory(),
    prefix: "usine-ci-",
  });
  const directory = InstanceDirectory.make(currentDirectory);
  const currentInstance = yield* Ref.make(selectedInstance);
  const observed = yield* Ref.make(
    CheckSnapshot.make({ pullRequestState: "open", head, state: "pending" }),
  );
  const itemState = yield* Ref.make<"OPEN" | "CLOSED" | "MERGED" | "gone">("OPEN");
  const observationFailure = yield* Ref.make(Option.none<GitHubApiError | GitHubRateLimitError>());
  const snapshotFailure = yield* Ref.make(Option.none<GitHubApiError>());
  const snapshotIsDraft = yield* Ref.make(false);
  const mergeable = yield* Ref.make<PullRequestPayload["mergeable"]>("CONFLICTING");
  const tasks = yield* Ref.make<ReadonlyArray<string>>([]);
  const executions = yield* Ref.make<ReadonlyArray<StepExecution>>([]);
  const mutations = yield* Ref.make<
    ReadonlyArray<{ readonly item: number; readonly mutation: ItemLabelMutation }>
  >([]);
  const result = StepResult.make({
    message:
      report === "handoff"
        ? `[usine:awaiting-ci]\n${jsonKey({ pull_request: 815, head, fix_loop: "fix", timeout_seconds: timeoutSeconds, on_green: [{ item: 815, add: ["implemented"], remove: ["agent-in-progress"] }] })}`
        : "Implemented #811 and opened pull request #815.",
    facts: [
      PullRequest.make({
        number: 815,
        url: new URL(fixturePayload.url),
        head: Option.some(head),
      }),
    ],
  });
  const executor = Layer.succeed(StepExecutor)({
    workers: Effect.succeed([WorkerName.make("local")]),
    isLive: () => Effect.succeed(false),
    outcome: () => Effect.succeedNone,
    recover: () => Effect.succeed("found" as const),
    intervene: () => Effect.void,
    interrupt: () => Effect.void,
    occupy: (worker) => Effect.succeed({ worker, kind: "local", release: Effect.void }),
    sweep: Effect.void,
    discard: () => Effect.void,
    reserve: () =>
      Effect.succeed({ worker: WorkerName.make("local"), kind: "local", release: Effect.void }),
    execute: (execution) =>
      Ref.update(executions, (all) => [...all, execution]).pipe(
        Effect.andThen(Ref.updateAndGet(tasks, (all) => [...all, execution.task])),
        Effect.flatMap((all) =>
          all.length === 1
            ? Effect.succeed(result)
            : Effect.isEffect(fixCompletion)
              ? fixCompletion
              : fixCompletion(execution),
        ),
        Effect.map(StepCompletion.fromResult),
      ),
  });
  const pendingStarted = yield* Deferred.make<void>();
  const pendingStalled = yield* Ref.make(false);
  // Replaces the fixed pending checks, such as with the read of a real adapter.
  const pendingDetails = yield* Ref.make(Option.none<GitHubChecks["Service"]["pendingDetails"]>());
  const pendingHistoryDeadline = yield* Ref.make(Option.none<DateTime.Utc>());
  const workflowRuns = yield* Ref.make<ReturnType<GitHubChecks["Service"]["workflowRuns"]>>(
    Effect.succeed(HeadWorkflowRunState.make({ failed: [], running: [] })),
  );
  const needsDeadline = yield* Ref.make(Option.none<DateTime.Utc>());
  const unfinishedChecks = yield* Ref.make<ReadonlyArray<UnfinishedCheck>>([]);
  const failedChecks = yield* Ref.make<ReadonlyArray<FailedCheck>>([failedCheck("ci", gateJob)]);
  const baseHead = yield* Ref.make(Option.some(base));
  const baseFailures = yield* Ref.make<
    Effect.Effect<ReadonlySet<ObservedCheckName>, GitHubApiError>
  >(Effect.succeed(new Set<ObservedCheckName>()));
  const failedStatuses = yield* Ref.make<ReadonlyArray<string>>([]);
  const baseStatuses = yield* Ref.make<ReadonlyArray<FailedCheck>>([]);
  // Runs while `failures` reads the failed checks, such as a rerun that concludes meanwhile.
  const duringFailures = yield* Ref.make<Effect.Effect<void>>(Effect.void);
  // Runs just after `failures` returns, such as a check that fails then.
  const afterFailures = yield* Ref.make<Effect.Effect<void>>(Effect.void);
  // Fails the `failedStatuses` read. GitHub refuses it without the `statuses` permission; the
  // adapter's `unfinishedChecks` then reports the check runs alone, so it reads `unfinishedChecks`.
  const statusReadFailure = yield* Ref.make(Option.none<GitHubApiError | GitHubRateLimitError>());
  const baseStatusReadFailure = yield* Ref.make(
    Option.none<GitHubApiError | GitHubRateLimitError>(),
  );
  // Fails the whole `unfinishedChecks` read.
  const unfinishedReadFailure = yield* Ref.make(
    Option.none<GitHubApiError | GitHubRateLimitError>(),
  );
  const readOr = <A, E>(failure: Ref.Ref<Option.Option<E>>, read: Effect.Effect<A>) =>
    Ref.get(failure).pipe(
      Effect.flatMap(Option.match({ onNone: () => read, onSome: Effect.fail })),
    );
  const rerunFacts = yield* Ref.make<Pick<WorkflowRunFacts, "scope" | "attempt">>({
    scope: "pull_request",
    attempt: 1,
  });
  const submittedReruns = yield* Ref.make<ReadonlyArray<WorkflowRerun>>([]);
  const checks = Layer.succeed(GitHubChecks)({
    prepareRerun: (request) =>
      Effect.map(Ref.get(rerunFacts), (facts) => ({
        run: WorkflowRunFacts.make({
          repository: request.repository,
          workflowRunId: request.workflowRunId,
          head,
          completed: true,
          ...facts,
        }),
        pullRequests: Effect.succeed([GitHubItemNumber.make(815)]),
        submit: Ref.update(submittedReruns, (requests) => [...requests, request]),
      })),
    all: () => Effect.die("the reconcile lists no passed checks"),
    workflowRuns: (_repository, _head, deadline) =>
      Ref.set(needsDeadline, Option.fromUndefinedOr(deadline)).pipe(
        Effect.andThen(workflowRuns.pipe(Ref.get, Effect.flatten)),
      ),
    unfinishedChecks: () => readOr(unfinishedReadFailure, Ref.get(unfinishedChecks)),
    pendingDetails: (repository, head, historyDeadline) =>
      Effect.gen(function* () {
        const replacement = yield* Ref.get(pendingDetails);
        if (Option.isSome(replacement))
          return yield* replacement.value(repository, head, historyDeadline);
        yield* Ref.set(pendingHistoryDeadline, Option.some(historyDeadline));
        yield* Deferred.succeed(pendingStarted, undefined);
        if (yield* Ref.get(pendingStalled)) return yield* Effect.never;
        return PendingCheckReport.make({
          checks: [
            PendingCheck.make({
              name: "test (web)",
              status: "in_progress",
              startedAt: Option.some(DateTime.makeUnsafe("2026-11-05T19:54:00Z")),
              elapsedMilliseconds: Option.some(31 * 60000),
              previousDurationMilliseconds: Option.some(6 * 60000),
            }),
            PendingCheck.make({
              name: "test (lint)",
              status: "in_progress",
              startedAt: Option.none(),
              elapsedMilliseconds: Option.none(),
              previousDurationMilliseconds: Option.none(),
            }),
            PendingCheck.make({
              name: "test (server)",
              status: "queued",
              startedAt: Option.none(),
              elapsedMilliseconds: Option.none(),
              previousDurationMilliseconds: Option.none(),
            }),
          ],
          omitted: 2,
        });
      }),
    snapshot: () =>
      Effect.gen(function* () {
        const failure = yield* Ref.get(observationFailure);
        if (Option.isSome(failure)) return yield* failure.value;
        return yield* Ref.get(observed);
      }),
    failures: () =>
      duringFailures.pipe(
        Ref.get,
        Effect.flatten,
        Effect.andThen(Ref.get(observed)),
        Effect.flatMap(({ state }) =>
          state === "conflict"
            ? Effect.die("A merge conflict has no failed check logs")
            : Ref.get(failedChecks).pipe(
                Effect.map((checks) =>
                  CheckFailureEvidence.make({
                    checks,
                    excerpt: checks.length === 0 ? "" : "TypeError: failing CI log",
                  }),
                ),
              ),
        ),
        Effect.tap(() => afterFailures.pipe(Ref.get, Effect.flatten)),
      ),
    failedCheckNames: (_repository, sha) =>
      sha === base
        ? Ref.get(baseFailures).pipe(Effect.flatten)
        : Ref.get(failedChecks).pipe(
            Effect.map((checks) => new Set(checks.map(({ name }) => name))),
          ),
    failedStatuses: (_repository, sha) =>
      readOr(
        sha === base ? baseStatusReadFailure : statusReadFailure,
        sha === base
          ? Ref.get(baseStatuses)
          : Ref.get(failedStatuses).pipe(
              Effect.map((names) => names.map((name) => failedStatus(name, "failure"))),
            ),
      ).pipe(
        Effect.map((checks) =>
          CheckFailureEvidence.make({
            checks,
            excerpt: checks.map(({ name }) => `${name}\nBuild failed`).join("\n\n"),
          }),
        ),
      ),
  });
  const writer = Layer.succeed(GitHubItemWriter)({
    updateLabels: (_repository, item, mutation) =>
      Ref.update(mutations, (all) => [...all, { item, mutation }]).pipe(Effect.as([])),
  });
  const polling = Layer.succeed(GitHubPolling)({
    itemLabels: () => Effect.die("unused item labels"),
    baseRefHead: unmovedBaseRefHead,
    changes: (_repository, cursor) =>
      Effect.gen(function* () {
        if ((yield* Ref.get(itemState)) === "gone")
          return RepositoryNotModified.make({ cursor, nextPollAt: Option.none() });
        return RepositoryChanges.make({
          cursor,
          items: [
            ChangedPullRequest.make({
              number: fixturePayload.number,
              updatedAt: DateTime.makeUnsafe(fixturePayload.updatedAt),
            }),
          ],
          backlog: false,
          nextPollAt: Option.none(),
        });
      }),
    checkOpenIssues: () => Effect.succeed({ missing: [], changed: [] }),
    labels: () =>
      Effect.succeed(RepositoryLabelCatalog.make({ labels: [], entityTag: Option.none() })),
    snapshot: () =>
      Effect.gen(function* () {
        const failure = yield* Ref.get(snapshotFailure);
        if (Option.isSome(failure)) return yield* failure.value;
        const { head, state } = yield* Ref.get(observed);
        const currentState = yield* Ref.get(itemState);
        if (currentState === "gone")
          return yield* GitHubItemNotFoundError.make({
            operation: "fetch-pull-request-snapshot",
            item: 815,
            message: "Pull request no longer exists",
          });
        const currentBase = yield* Ref.get(baseHead);
        return PullRequestSnapshot.make({
          payload: PullRequestPayload.make({
            ...fixturePayload,
            state: currentState,
            isDraft: yield* Ref.get(snapshotIsDraft),
            merged: currentState === "MERGED",
            headRefOid: head,
            ...Option.match(currentBase, {
              onNone: () => ({}),
              onSome: (baseRefOid) => ({ baseRefOid }),
            }),
            mergeable: state === "conflict" ? yield* Ref.get(mergeable) : "UNKNOWN",
            statusCheckRollup:
              state === "conflict" ? null : { state: state === "success" ? "SUCCESS" : "FAILURE" },
          }),
          contentHash: ContentHash.make("b".repeat(64)),
        });
      }),
  });
  const engine = engineLayer(directory).pipe(
    Layer.provide(catalogPools),
    Layer.provide(executor),
    Layer.provide(
      Layer.effect(
        LoopEffects,
        Effect.gen(function* () {
          const items = yield* GitHubItemWriter;
          const handler = gitHubLabelHandler(items);
          const plan = gitHubPlugin.effects?.[0]?.plan;
          assert(plan !== undefined);
          return LoopEffects.of({
            ...LoopEffects.empty,
            declared: (run, context, deferred) =>
              Effect.sync(() => {
                const change = green[run.loop];
                if (context.moment !== "ci_green" || deferred) return Option.some([]);
                if (change === undefined) return Option.none();
                const ctx = { ...context, item: Option.some(rawItemRef(run.itemKey)) };
                const entries = [
                  Option.getSuccess(plan.bind({ ...change, target: "item" }, ctx)),
                  Option.flatMap(change.pullRequest, (value) =>
                    Option.getSuccess(plan.bind({ ...value, target: "pull_request" }, ctx)),
                  ),
                ];
                return Option.some(
                  entries
                    .flatMap(Option.toArray)
                    .map((bound) => ({ bound, idempotent: true, refusal: Option.none<string>() })),
                );
              }),
            idempotent: (name) => name === GITHUB_LABELS,
            apply: handler.apply,
          });
        }),
      ).pipe(Layer.provide(writer)),
    ),
    Layer.provide(
      triggerConditionLayer.pipe(
        Layer.provide(itemProjectionReaderLayer),
        Layer.provide(CiFixRecheck.layer),
        Layer.provide(sources),
        Layer.provide(polling),
        Layer.provide(celWithStreams),
        Layer.provide(
          Layer.succeed(CurrentInstance)({
            ...fixedInstance(selectedInstance),
            get: Ref.get(currentInstance),
          }),
        ),
      ),
    ),
  );
  const parser = ConfigParser.layer.pipe(Layer.provide(celWithStreams));
  const dependencies = Layer.mergeAll(engine, checks, writer, polling, parser, celWithStreams).pipe(
    Layer.provideMerge(appIdentityKind),
  );
  const runtime = CiMonitor.layer.pipe(Layer.provideMerge(dependencies));
  return {
    dependencies,
    rerunFacts,
    submittedReruns,
    currentInstance,
    observed,
    itemState,
    observationFailure,
    snapshotFailure,
    snapshotIsDraft,
    pendingStarted,
    pendingStalled,
    pendingDetails,
    pendingHistoryDeadline,
    workflowRuns,
    needsDeadline,
    unfinishedChecks,
    failedChecks,
    baseHead,
    baseFailures,
    failedStatuses,
    baseStatuses,
    duringFailures,
    afterFailures,
    statusReadFailure,
    baseStatusReadFailure,
    unfinishedReadFailure,
    mergeable,
    tasks,
    executions,
    mutations,
    runtime,
    timeoutSeconds,
    directory,
  };
});

// SQLite and worker progress use real time even when the CI deadline uses the test clock.
export const waitForProgress = <A, E, R>(
  read: Effect.Effect<A, E, R>,
  until: (value: A) => boolean,
) =>
  read.pipe(
    Effect.repeat({ until, schedule: Schedule.spaced("10 millis") }),
    Effect.timeout("25 seconds"),
    Effect.provideService(Clock.Clock, Clock.Clock.defaultValue()),
  );

// A handoff commits as soon as the engine claims the fix. Its worker starts asynchronously.
export const waitForFixTask = (setup: CiScenario) =>
  waitForProgress(Ref.get(setup.tasks), (tasks) => tasks.length >= 2);

export const passCiDeadline = (setup: CiScenario) =>
  TestClock.adjust(setup.timeoutSeconds * 1000 + 1);

// Opens a Run of `triggered` for the Item numbered `item` and waits until it waits for CI.
export const openWaitOf = Effect.fn("test.openCiWaitOf")(function* (
  triggered: LoopFile,
  item: number,
  itemPayload: Schema.Json,
) {
  const fixtureInstance = yield* instance;
  const engine = yield* RunEngine;
  const expressions = yield* ExpressionEngine;

  const submission = yield* triggerSubmission(expressions, {
    source: gitHubPluginName,
    subject: Option.none(),
    factoryDepth: FactoryDepth.make(2),
    loop: triggered,
    agent: agent.agent,
    dedupKey: DedupKey.make("ci-development"),
    cycleGeneration: CycleGeneration.make(0),
    itemKey: gitHubItemKey(repository, item),
    lanes: Option.none(),
    labels: Option.none(),
    stream: { labels: true, subject: "item" },
    approvalNotes: noApprovalNotes,
    payload: itemPayload,
    receivedAt: yield* DateTime.now,
    repository: fixtureInstance.config.repos[0] ?? assert.fail("missing repo"),
    revision: RepositoryRevision.make(head),
    task: AttemptTask.make("Implement"),
  });
  const accepted = yield* engine.submit(submission);
  assert(accepted._tag === "Claimed");
  yield* waitForProgress(
    engine.inspect(accepted.runId),
    ({ run }) => run.state._tag === "AwaitingCi",
  );
  return accepted.runId;
});

// The head of pull request 815 when its Run started, before the Attempt pushed `head`.
const startingHead = CommitSha.make("0".repeat(40));

export const openWait = Effect.fn("test.openCiWait")(function* (
  timeoutSeconds: number,
  sameLoop = false,
) {
  const fixturePayload = yield* payload;
  return yield* openWaitOf(
    LoopFile.make({
      ...loop,
      name: sameLoop === true ? loop.name : LoopName.make("development"),
      ci: Option.some(CiPolicy.make({ fixLoop: loop.name, timeoutSeconds })),
      labels: greenLabels(developmentGreen),
    }),
    815,
    PullRequestPayload.make({ ...fixturePayload, headRefOid: startingHead }),
  );
});

export type CiScenario = Effect.Success<ReturnType<typeof scenario>>;

export const failedAttempt = (snapshot: RunSnapshot) => {
  const attempt = snapshot.attempts.at(-1) ?? assert.fail("missing attempt");
  const outcome = Option.getOrNull(attempt.outcome);
  assert(outcome?._tag === "Failed");
  return { attemptId: attempt.id, failure: outcome.failure };
};

// An instance whose only project includes the repository `name`, as a rerun watch requires.
export const projectInstance = Effect.fn("test.projectInstance")(function* (name: RepositoryName) {
  const config = yield* Schema.decodeEffect(UsineConfig)({
    version: 2,
    repos: [{ name }],
    projects: [{ id: "demo", name: "Demo", repositories: [name] }],
  });
  return LoadedInstance.make({ ...(yield* instance), config, loops: [] });
});

// Reruns the CI run of a failed wait through usine, and reads green CI on the same head.
export const rerunPasses = Effect.fn("test.rerunPasses")(function* (
  setup: CiScenario,
  configured: LoadedInstance,
  runId: RunId,
) {
  const engine = yield* RunEngine;
  const monitor = yield* CiMonitor;
  const failed = yield* engine.inspect(runId);
  const { attemptId } = failedAttempt(failed);
  assert.strictEqual((yield* Ref.get(setup.mutations)).length, 0);
  yield* monitor.rerunWorkflow(
    WorkflowRerun.make({ repository, workflowRunId: gateRunId, failedOnly: false }),
  );
  yield* Ref.set(
    setup.workflowRuns,
    Effect.succeed(HeadWorkflowRunState.make({ failed: [], running: [] })),
  );
  yield* Ref.set(
    setup.observed,
    CheckSnapshot.make({ pullRequestState: "open", head, state: "success" }),
  );
  yield* monitor.reconcile(configured, Option.none());
  const resolved = yield* engine.inspect(runId);
  assert.isTrue(Option.contains(resolved.resolvedFailureAttemptId, attemptId));
  assert.strictEqual((yield* Ref.get(setup.mutations)).length, 1);
  assert.strictEqual((yield* Ref.get(setup.tasks)).length, 1);
});
