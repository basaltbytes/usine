// @module-tag timing
import { ObservedCheckName } from "@usine/core/check-run";
import { FactorySource } from "../src/factory/source.ts";
import { FactoryDepth } from "@usine/core/factory-event";
import { gitHubLabelHandler } from "@usine/plugin-github";
import { GITHUB_LABELS } from "@usine/core/effect";
import { rawItemRef } from "@usine/core/item";
import { itemProjectionReaderLayer } from "./support/polling.ts";
import { gitHubPluginName } from "@usine/github/items";
import { gitHubHostOverStore } from "./support/polling.ts";
import { LoopEffects } from "@usine/engine/effects";
import { jsonKey } from "@usine/core/json-key";
import { assert, it } from "@effect/vitest";
// The retention assertion must run after Node’s check phase releases native async handles.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { setImmediate } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";
// Synchronous Node path callbacks retain the host platform’s path semantics.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { join } from "node:path";
import { queryObjects } from "node:v8";
import { NodeServices } from "@effect/platform-node";
import { AgentFile } from "@usine/config/agent";
import { UsineConfig } from "@usine/config/factory";
import { LoadedInstance } from "@usine/config/instance";
import { LoopFile, LoopLabels, PromptTemplate } from "@usine/config/loop";
import { ConfigParser } from "@usine/config/parser";
import { Trigger } from "@usine/config/stream";
import { AgentName, AgentPersona } from "@usine/core/agent";
import { Harness, ModelId } from "@usine/core/agent/brain";
import { AttemptTask } from "@usine/core/attempt";
import { declaredWorkers, runSummaryView, runView } from "../src/operator/projection.ts";
import { MissingLabelsFailureView } from "@usine/api/run";
import { runNeedsAttention } from "../src/board/items.ts";
import { CiPolicy } from "@usine/core/ci";
import { CycleGeneration, CycleLimit } from "@usine/core/cycle-budget";
import { DedupKey, Event, EventId } from "@usine/core/event";
import { InstanceDirectory } from "@usine/core/instance";
import { GitHubLabelName } from "@usine/core/label";
import { LoopGreenLabels, LoopLabelChange, LoopName } from "@usine/core/loop";
import { CommitSha, RepositoryName, RepositoryRevision } from "@usine/core/repository";
import * as RunState from "@usine/core/run/state";
import { ApprovalSource } from "@usine/core/run/approval";
import { StepName } from "@usine/core/step";
import { PullRequest, StepCompletion, StepResult } from "@usine/core/step/result";
import { WorkerName } from "@usine/core/worker";
import { CycleBudgets } from "@usine/engine/cycle-budget";
import { RunReader, type RunSnapshot, summarizeRun } from "@usine/engine/run-reader";
import { LoopControl } from "@usine/engine/loop-control";
import { EnginePersistenceError, RunEngine, Submission } from "@usine/engine/engine";
import { layer as engineLayer } from "@usine/engine/local-sqlite";
import { type StepExecution, StepExecutor } from "@usine/engine/step-executor";
import { ExpressionEngine, Source } from "@usine/expression/expression-engine";
import {
  ActionsJobRef,
  CheckFailureEvidence,
  CheckSnapshot,
  FailedCheck,
  GitHubChecks,
  FailedWorkflowRun,
  HeadWorkflowRunState,
  PendingCheck,
  PendingCheckReport,
  RunningWorkflowRun,
  UnfinishedCheck,
  WorkflowJob,
} from "@usine/github/checks";
import { GitHubItemWriter, type ItemLabelMutation } from "@usine/github/item-writer";
import { GitHubApiError, GitHubRateLimitError } from "@usine/github/github-app";
import {
  ChangedPullRequest,
  ContentHash,
  GitHubPolling,
  GitHubItemNotFoundError,
  IssuePayload,
  PullRequestPayload,
  PullRequestSnapshot,
  RepositoryChanges,
  RepositoryNotModified,
  RepositoryLabelCatalog,
} from "@usine/github/polling";
import {
  DateTime,
  Deferred,
  Effect,
  FileSystem,
  Fiber,
  Layer,
  Logger,
  Option,
  Ref,
  Schedule,
  Schema,
} from "effect";
import { TestClock } from "effect/testing";
import { sqliteTempDirectory } from "../../../tooling/test/sqlite.mts";
import { triggerConditionLayer } from "../src/trigger-condition.ts";
import { attachedSourcesLayer, gitHubSourcesLayer } from "./support/sources.ts";
import { gitHubPlugin } from "@usine/plugin-github";
import { schedulePlugin } from "@usine/plugin-schedule";
import { Orchestrator } from "../src/orchestrator.ts";
import { PluginSupervisor } from "../src/plugins/supervisor.ts";
import { fixedInstance } from "./support/current-instance.ts";
import { CurrentInstance } from "../src/current-instance/current-instance.ts";
import { CiReconciler } from "../src/ci/reconciler.ts";
import { GitHubBackoff } from "../src/github-client/backoff.ts";
import { GitHubTokenRecord } from "../src/github-client/token.ts";
import { SourceFailures } from "../src/plugins/source/failures.ts";
import type { SourceFailure } from "@usine/core/plugin";
import { SourceStatus } from "../src/plugins/source/status.ts";
import { CiMonitor } from "../src/ci/ci.ts";
import { CiFixRecheck } from "../src/ci/fix-recheck.ts";
import { TestPolling, testPollingLayer } from "./support/polling.ts";
import { noApprovalNotes } from "../src/approval.ts";
import {
  CI_INSTRUCTIONS,
  ISSUE_INSTRUCTIONS,
  triggerSubmission,
  withGeneratedInstructions,
} from "../src/trigger-submission.ts";
import { GitHubItemNumber, gitHubItemKey } from "@usine/github/item";
import { inertGitHubLabelWriterLayer, unmovedBaseRefHead } from "./support/polling.ts";
import { catalogPools } from "./support/pools.ts";
import { appIdentityKind } from "./support/github-app.ts";
import { celWithStreams } from "./support/streams.ts";
import { issueStream, pullRequestStream } from "./support/streams.ts";
import { intakeLayer } from "./support/intake.ts";

const repository = RepositoryName.make("basaltbytes/usine");
const base = CommitSha.make("d".repeat(40));
const head = CommitSha.make("a".repeat(40));
// The CI run on #1193 whose gate job failed because the jobs it needs stayed queued.
const gateRunId = 43098104121;
const gateJob = ActionsJobRef.make({ runId: gateRunId, jobId: 9001 });
const job = (id: number, name: string, status: string, conclusion?: string) =>
  WorkflowJob.make({ id, name, status, conclusion: Option.fromUndefinedOr(conclusion) });
const failedCheck = (name: string, actionsJob?: ActionsJobRef) =>
  FailedCheck.make({
    name: ObservedCheckName.make(name),
    actionsJob: Option.fromNullishOr(actionsJob),
  });
const failedStatus = (name: string, state: "failure" | "error") =>
  FailedCheck.make({ name: ObservedCheckName.make(name), commitStatus: Option.some(state) });
const agent = AgentFile.make({
  name: AgentName.make("developer"),
  harness: Harness.make("codex"),
  model: ModelId.make("gpt-6.1-sol"),
  effort: "high",
  persona: AgentPersona.make("Implement changes."),
});
const loop = LoopFile.make({
  name: LoopName.make("fix"),
  maxCycles: CycleLimit.make(2),
  trigger: Trigger.make({ on: pullRequestStream.name, if: Source.make("false") }),
  selector: Option.none(),
  approval: "none",
  step: StepName.make("run"),
  agent: agent.name,
  body: PromptTemplate.make("Fix the failing checks."),
});
const instance = Effect.gen(function* () {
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
const payload = Schema.decodeEffect(PullRequestPayload)({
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
const developmentGreen = LoopGreenLabels.make({
  add: [GitHubLabelName.make("implemented")],
  remove: [GitHubLabelName.make("agent-in-progress")],
});

/** Returns `labels.on_green` with `green`, which a loop with a CI policy declares. */
const greenLabels = (green: LoopGreenLabels = LoopGreenLabels.make({})) =>
  Option.some(LoopLabels.make({ onGreen: Option.some(green) }));

const scenario = Effect.fn("test.ciScenario")(function* (
  timeoutSeconds: number,
  configured: LoadedInstance | undefined = undefined,
  fixCompletion: Effect.Effect<StepResult> = Effect.succeed(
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
        Effect.flatMap((all) => (all.length === 1 ? Effect.succeed(result) : fixCompletion)),
        Effect.map(StepCompletion.fromResult),
      ),
  });
  const pendingStarted = yield* Deferred.make<void>();
  const pendingStalled = yield* Ref.make(false);
  const pendingHistoryDeadline = yield* Ref.make(Option.none<DateTime.Utc>());
  const workflowRuns = yield* Ref.make<
    Effect.Effect<HeadWorkflowRunState, GitHubApiError | GitHubRateLimitError>
  >(Effect.succeed(HeadWorkflowRunState.make({ failed: [], running: [] })));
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
  const checks = Layer.succeed(GitHubChecks)({
    workflowRuns: () => workflowRuns.pipe(Ref.get, Effect.flatten),
    unfinishedChecks: () => readOr(unfinishedReadFailure, Ref.get(unfinishedChecks)),
    pendingDetails: (_repository, _head, historyDeadline) =>
      Effect.gen(function* () {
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
    failedCheckNames: (_repository, sha) => {
      assert.strictEqual(sha, base);
      return Ref.get(baseFailures).pipe(Effect.flatten);
    },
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
    currentInstance,
    observed,
    itemState,
    observationFailure,
    snapshotFailure,
    snapshotIsDraft,
    pendingStarted,
    pendingStalled,
    pendingHistoryDeadline,
    workflowRuns,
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

// A handoff commits as soon as the engine claims the fix. Its worker starts asynchronously.
const waitForFixTask = (setup: CiScenario) =>
  Ref.get(setup.tasks).pipe(
    Effect.repeat({ until: (tasks) => tasks.length >= 2, schedule: Schedule.spaced("10 millis") }),
    Effect.timeout("25 seconds"),
  );

// Opens a Run of `triggered` for the Item numbered `item` and waits until it waits for CI.
const openWaitOf = Effect.fn("test.openCiWaitOf")(function* (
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
  yield* engine.inspect(accepted.runId).pipe(
    Effect.repeat({
      until: ({ run }) => run.state._tag === "AwaitingCi",
      schedule: Schedule.spaced("10 millis"),
    }),
    Effect.timeout("5 seconds"),
  );
  return accepted.runId;
});

// The head of pull request 815 when its Run started, before the Attempt pushed `head`.
const startingHead = CommitSha.make("0".repeat(40));

const openWait = Effect.fn("test.openCiWait")(function* (timeoutSeconds: number, sameLoop = false) {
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

const issuePayload = Schema.decodeEffect(IssuePayload)({
  number: 811,
  title: "Add a feature",
  body: "",
  url: `https://github.com/${repository}/issues/811`,
  state: "OPEN",
  stateReason: null,
  createdAt: "2026-11-01T00:00:00Z",
  updatedAt: "2026-11-01T00:00:00Z",
  closedAt: null,
  author: null,
  issueType: null,
  milestone: null,
  labels: { totalCount: 1, nodes: [{ name: "agent-in-progress" }] },
  labelEvents: {},
  assignees: { totalCount: 0, nodes: [] },
  comments: { totalCount: 0, nodes: [] },
  closedByPullRequestsReferences: { totalCount: 0, nodes: [] },
});

// A development loop on issues that ends with a pull request whose CI must pass.
const issueLoop = (green: LoopGreenLabels) =>
  LoopFile.make({
    ...loop,
    name: LoopName.make("development"),
    trigger: Trigger.make({ on: issueStream.name, if: Source.make("false") }),
    ci: Option.some(CiPolicy.make({ fixLoop: loop.name, timeoutSeconds: 3600 })),
    labels: greenLabels(green),
  });

// Runs an Attempt of a development loop that declares `green` and reports without the old CI
// handoff, then observes green CI on its pull request.
const greenAfterProseReport = Effect.fn("test.greenAfterProseReport")(function* (
  green: LoopGreenLabels,
) {
  const fixtureInstance = yield* instance;
  const development = issueLoop(green);
  const configured = LoadedInstance.make({ ...fixtureInstance, loops: [loop, development] });
  const setup = yield* scenario(3600, configured, undefined, "prose", { development: green });
  return yield* Effect.gen(function* () {
    const engine = yield* RunEngine;
    const issue = yield* issuePayload;
    const runId = yield* openWaitOf(development, 811, issue);
    yield* Ref.set(
      setup.observed,
      CheckSnapshot.make({ pullRequestState: "open", head, state: "success" }),
    );

    yield* (yield* CiMonitor).reconcile(configured, Option.none());

    const settled = yield* engine.inspect(runId);
    const applied = (yield* Ref.get(setup.mutations)).map(({ item, mutation }) => ({
      item,
      add: mutation.add,
      remove: mutation.remove,
    }));
    return { settled, applied, view: runView(settled, new Set(), declaredWorkers([])) };
  }).pipe(Effect.provide(setup.runtime));
});

it.live("green CI applies the issue's and the pull request's labels from labels.on_green", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { settled, applied, view } = yield* greenAfterProseReport(
        LoopGreenLabels.make({
          remove: [GitHubLabelName.make("agent-in-progress")],
          pullRequest: Option.some(
            LoopLabelChange.make({ add: [GitHubLabelName.make("ready-for-review")] }),
          ),
        }),
      );

      assert.strictEqual(settled.run.state._tag, "Succeeded");
      assert.deepStrictEqual(applied, [
        { item: 811, add: [], remove: ["agent-in-progress"] },
        { item: 815, add: ["ready-for-review"], remove: [] },
      ]);
      assert.isFalse(runNeedsAttention(view, false));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("green CI passes without labels when the loop sets on_green: {}", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { settled, applied, view } = yield* greenAfterProseReport(LoopGreenLabels.make({}));

      assert.strictEqual(settled.run.state._tag, "Succeeded");
      assert.deepStrictEqual(applied, []);
      assert.isFalse(runNeedsAttention(view, false));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

// A report that still ends with the CI handoff of earlier versions names other labels, which
// usine doesn't apply.
it.live("green CI applies the loop's labels and none from a report's old CI handoff", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const setup = yield* scenario(3600);
      yield* Effect.gen(function* () {
        const runId = yield* openWait(setup.timeoutSeconds);
        yield* Ref.set(
          setup.observed,
          CheckSnapshot.make({ pullRequestState: "open", head, state: "success" }),
        );
        const fixtureInstance = yield* instance;
        yield* (yield* CiMonitor).reconcile(fixtureInstance, Option.none());
        const settled = yield* (yield* RunEngine).inspect(runId);
        assert.strictEqual(settled.run.state._tag, "Succeeded");
        assert.deepStrictEqual(
          (yield* Ref.get(setup.mutations)).map(({ item, mutation }) => ({
            item,
            add: mutation.add,
            remove: mutation.remove,
          })),
          [{ item: 815, add: ["implemented"], remove: ["agent-in-progress"] }],
        );
      }).pipe(Effect.provide(setup.runtime));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

// The development loop isn't configured when its Attempt ends, so the wait lacks its labels.
it.live.each([
  { pullRequestState: "open" as const, state: "Failed", attention: true },
  { pullRequestState: "merged" as const, state: "Succeeded", attention: false },
])(
  "green CI on a wait without the loop's labels on a $pullRequestState pull request ends $state",
  ({ pullRequestState, state, attention }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const setup = yield* scenario(3600, undefined, undefined, "prose", {});
        yield* Effect.gen(function* () {
          const engine = yield* RunEngine;
          const runId = yield* openWait(setup.timeoutSeconds);
          const waiting = yield* engine.inspect(runId);
          assert(waiting.run.state._tag === "AwaitingCi");
          assert.strictEqual(waiting.run.state.handoff.loopLabels, "unconfigured");
          yield* Ref.set(
            setup.observed,
            CheckSnapshot.make({ pullRequestState, head, state: "success" }),
          );
          const fixtureInstance = yield* instance;
          yield* (yield* CiMonitor).reconcile(fixtureInstance, Option.none());
          const settled = yield* engine.inspect(runId);
          assert.strictEqual(settled.run.state._tag, state);
          const view = runView(settled, new Set(), declaredWorkers([]));
          assert.strictEqual(runNeedsAttention(view, false), attention);
          if (attention) {
            const outcome = Option.getOrNull(settled.attempts.at(-1)?.outcome ?? Option.none());
            assert(outcome?._tag === "Failed" && outcome.failure._tag === "MissingLabelsFailure");
            assert.include(outcome.failure.message, "loop development wasn't configured");
            assert.include(outcome.failure.message, "pull request #815");
            const shown = view.attempts.at(-1)?.outcome;
            assert(shown?._tag === "Failed");
            assert.deepStrictEqual(
              shown.failure,
              MissingLabelsFailureView.make({ message: outcome.failure.message }),
            );
          }
        }).pipe(Effect.provide(setup.runtime));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "reports a repository's failed CI reads under usine after the streak rule, after the repository is removed",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixtureInstance = yield* instance;
        const setup = yield* scenario(3600);
        const removed = LoadedInstance.make({
          ...fixtureInstance,
          config: UsineConfig.make({ ...fixtureInstance.config, repos: [] }),
        });
        const failure = GitHubApiError.make({
          operation: "read-ci-checks",
          status: Option.some(403),
          message: "GitHub returned HTTP status 403",
        });
        yield* Effect.gen(function* () {
          const runId = yield* openWait(setup.timeoutSeconds);
          const ci = yield* CiReconciler;
          const sourceFailures = yield* SourceFailures;
          const backoff = yield* GitHubBackoff;
          const reconciled = Effect.gen(function* () {
            yield* ci.reconcile(Option.none());
            return (yield* sourceFailures.current).flatMap(({ plugin, failure: reported }) =>
              plugin === "usine" ? [reported] : [],
            );
          });
          const expectReported = (expected: ReadonlyArray<SourceFailure>) =>
            Effect.map(reconciled, (reported) => assert.deepStrictEqual(reported, expected));
          yield* Ref.set(setup.observationFailure, Option.some(failure));

          yield* expectReported([]);
          yield* expectReported([]);
          const third = yield* reconciled;
          assert.deepStrictEqual(
            third.map(({ key, code, repository: named, cause }) => [key, code, named, cause]),
            [
              [
                "ci:basaltbytes/usine",
                "usine.ci_reconcile_failed",
                Option.some(repository),
                Option.some({
                  _tag: "Refusal" as const,
                  errorTag: "GitHubApiError",
                  status: Option.some(403),
                }),
              ],
            ],
          );
          assert.include(third[0]?.message ?? "", failure.operation);
          yield* expectReported(third);

          // A rate limit keeps the streak and the failure, and delays the instance's requests.
          const now = yield* DateTime.now;
          const retryAt = DateTime.add(now, { milliseconds: 50 });
          yield* Ref.set(
            setup.observationFailure,
            Option.some(
              GitHubRateLimitError.make({
                operation: failure.operation,
                message: "secondary rate limit",
                retryAt,
              }),
            ),
          );
          yield* expectReported(third);
          const until = yield* backoff.until;
          assert.strictEqual(until, DateTime.toEpochMillis(retryAt));
          yield* Ref.set(setup.observationFailure, Option.none());

          yield* expectReported([]);
          const engine = yield* RunEngine;
          const waiting = yield* engine.inspect(runId);
          assert.strictEqual(waiting.run.state._tag, "AwaitingCi");

          yield* Ref.set(setup.observationFailure, Option.some(failure));
          yield* expectReported([]);
          yield* expectReported([]);
          const again = yield* reconciled;
          assert.strictEqual(again.length, 1);
          yield* Ref.set(setup.observationFailure, Option.none());
          yield* Ref.set(
            setup.observed,
            CheckSnapshot.make({ pullRequestState: "open", head, state: "success" }),
          );

          yield* expectReported([]);
          const settled = yield* engine.inspect(runId);
          assert.strictEqual(settled.run.state._tag, "Succeeded");
          // Without a CI wait, the repository has no failure to report.
          yield* expectReported([]);
        }).pipe(
          Effect.provide(
            CiReconciler.layer.pipe(
              Layer.provideMerge(
                Layer.mergeAll(
                  SourceFailures.layer,
                  SourceStatus.layer,
                  GitHubBackoff.layer,
                  GitHubTokenRecord.layer,
                  Layer.succeed(CurrentInstance)(fixedInstance(removed)),
                ),
              ),
              Layer.provideMerge(setup.runtime),
            ),
          ),
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("the core reconciles a CI wait to green while no plugin source is attached", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixtureInstance = yield* instance;
      // The github plugin is registered, but no source is attached, as when it keeps failing.
      const setup = yield* scenario(
        3600,
        undefined,
        undefined,
        "handoff",
        undefined,
        attachedSourcesLayer([gitHubPlugin, schedulePlugin], []),
      );
      const stopped = Layer.succeed(PluginSupervisor)({
        run: Effect.never,
        preflight: () => Effect.succeedNone,
      });
      yield* Effect.gen(function* () {
        const engine = yield* RunEngine;
        const runId = yield* openWait(setup.timeoutSeconds);
        yield* Ref.set(
          setup.observed,
          CheckSnapshot.make({ pullRequestState: "open", head, state: "success" }),
        );
        yield* Effect.forkScoped((yield* Orchestrator).run);
        const settled = yield* engine.inspect(runId).pipe(
          Effect.repeat({
            until: ({ run }) => run.state._tag !== "AwaitingCi",
            schedule: Schedule.spaced("10 millis"),
          }),
          Effect.timeout("5 seconds"),
        );
        assert.strictEqual(settled.run.state._tag, "Succeeded");
        const applied = yield* Ref.get(setup.mutations);
        assert.strictEqual(applied.length, 1);
      }).pipe(
        Effect.provide(
          Orchestrator.layer.pipe(
            Layer.provide(Layer.succeed(FactorySource)({ run: Effect.never })),
            Layer.provide(stopped),
            Layer.provide(
              CiReconciler.layer.pipe(
                Layer.provide(
                  Layer.mergeAll(
                    SourceFailures.layer,
                    SourceStatus.layer,
                    GitHubBackoff.layer,
                    GitHubTokenRecord.layer,
                    Layer.succeed(CurrentInstance)(fixedInstance(fixtureInstance)),
                  ),
                ),
              ),
            ),
            Layer.provideMerge(setup.runtime),
          ),
        ),
      );
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("polling an open CI wait releases response bodies across six simulated hours", () =>
  Effect.gen(function* () {
    const fixtureInstance = yield* instance;
    class ResponseBody {
      readonly json: string;

      constructor(json: string) {
        this.json = json;
      }
    }

    const now = yield* TestClock.withLive(DateTime.now);
    yield* now.pipe(DateTime.toEpochMillis, TestClock.setTime);
    const setup = yield* scenario(8 * 60 * 60);
    yield* Effect.gen(function* () {
      const runId = yield* TestClock.withLive(openWait(setup.timeoutSeconds));
      const engine = yield* RunEngine;
      const monitor = yield* CiMonitor;
      const context = yield* Effect.context<never>();

      const poll = monitor.reconcile(fixtureInstance, Option.none()).pipe(
        Effect.andThen(engine.inspect(runId)),
        Effect.map(
          (snapshot) =>
            new ResponseBody(jsonKey(runView(snapshot, new Set(), declaredWorkers([])))),
        ),
        Effect.withSpan("http.request"),
        Effect.asVoid,
        Effect.provideContext(context),
      );
      for (let hour = 0; hour <= 6; hour++) {
        for (let request = 0; request < 8; request++) {
          yield* poll;
        }
        yield* Effect.promise(() => setImmediate());
        queryObjects(ResponseBody, { format: "count" });
        yield* Effect.promise(() => setImmediate());
        assert.strictEqual(queryObjects(ResponseBody, { format: "count" }), 0);

        assert.strictEqual((yield* engine.inspect(runId)).run.state._tag, "AwaitingCi");

        assert.strictEqual((yield* Ref.get(setup.tasks)).length, 1);

        assert.strictEqual((yield* Ref.get(setup.mutations)).length, 0);
        if (hour < 6) yield* TestClock.adjust("1 hour");
      }
    }).pipe(Effect.provide(setup.runtime));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("green CI observed after the deadline applies the recorded labels once", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixtureInstance = yield* instance;
      const setup = yield* scenario(1);
      yield* Effect.gen(function* () {
        const engine = yield* RunEngine;
        const monitor = yield* CiMonitor;
        const runId = yield* openWait(setup.timeoutSeconds);

        yield* monitor.reconcile(fixtureInstance, Option.none());

        assert.strictEqual((yield* Ref.get(setup.tasks)).length, 1);

        assert.strictEqual((yield* Ref.get(setup.mutations)).length, 0);
        yield* Ref.set(
          setup.observed,
          CheckSnapshot.make({ pullRequestState: "open", head, state: "success" }),
        );
        yield* Effect.sleep("1100 millis");

        yield* monitor.reconcile(fixtureInstance, Option.none());

        yield* monitor.reconcile(fixtureInstance, Option.none());

        assert.strictEqual((yield* engine.inspect(runId)).run.state._tag, "Succeeded");

        assert.strictEqual((yield* Ref.get(setup.mutations)).length, 1);

        assert.strictEqual((yield* Ref.get(setup.tasks)).length, 1);
      }).pipe(Effect.provide(setup.runtime));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

const closedPullRequestCases = [
  { pullRequest: "closed", state: "success" },
  { pullRequest: "merged", state: "failure" },
] as const;

it.live.each(closedPullRequestCases)(
  "a pull request $pullRequest with $state CI ends the wait without labels, a fix, or an agent failure",
  ({ pullRequest, state }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixtureInstance = yield* instance;
        const setup = yield* scenario(3600);
        yield* Effect.gen(function* () {
          const engine = yield* RunEngine;
          const runId = yield* openWait(setup.timeoutSeconds);
          yield* Ref.set(
            setup.observed,
            CheckSnapshot.make({ pullRequestState: pullRequest, head, state }),
          );

          yield* (yield* CiMonitor).reconcile(fixtureInstance, Option.none());

          const settled = yield* engine.inspect(runId);
          const outcome = Option.getOrNull(settled.attempts.at(-1)?.outcome ?? Option.none());
          if (pullRequest === "merged") {
            assert.strictEqual(settled.run.state._tag, "Succeeded");
            assert.strictEqual(outcome?._tag, "Succeeded");
          } else {
            assert(settled.run.state._tag === "Canceled");
            assert.deepStrictEqual(
              settled.run.state.reason,
              RunState.PullRequestClosed.make({ pullRequest: GitHubItemNumber.make(815) }),
            );
            assert.strictEqual(outcome?._tag, "Canceled");
          }
          const mutations = yield* Ref.get(setup.mutations);
          assert.deepStrictEqual(mutations, []);
          assert.strictEqual((yield* Ref.get(setup.tasks)).length, 1);
        }).pipe(Effect.provide(setup.runtime));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("green CI on a merged pull request applies the recorded labels", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixtureInstance = yield* instance;
      const setup = yield* scenario(3600);
      yield* Effect.gen(function* () {
        const engine = yield* RunEngine;
        const runId = yield* openWait(setup.timeoutSeconds);
        yield* Ref.set(
          setup.observed,
          CheckSnapshot.make({ pullRequestState: "merged", head, state: "success" }),
        );

        yield* (yield* CiMonitor).reconcile(fixtureInstance, Option.none());

        assert.strictEqual((yield* engine.inspect(runId)).run.state._tag, "Succeeded");
        assert.strictEqual((yield* Ref.get(setup.mutations)).length, 1);
        assert.strictEqual((yield* Ref.get(setup.tasks)).length, 1);
      }).pipe(Effect.provide(setup.runtime));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("a force-pushed branch of a closed pull request supersedes the wait", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixtureInstance = yield* instance;
      const setup = yield* scenario(3600);
      yield* Effect.gen(function* () {
        const engine = yield* RunEngine;
        const runId = yield* openWait(setup.timeoutSeconds);
        const pushed = CommitSha.make("c".repeat(40));
        yield* Ref.set(
          setup.observed,
          CheckSnapshot.make({ pullRequestState: "closed", head: pushed, state: "pending" }),
        );

        yield* (yield* CiMonitor).reconcile(fixtureInstance, Option.none());

        const settled = yield* engine.inspect(runId);
        assert(settled.run.state._tag === "Canceled");
        assert.deepStrictEqual(
          settled.run.state.reason,
          RunState.HeadChanged.make({ head: pushed }),
        );
      }).pipe(Effect.provide(setup.runtime));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "a pull request closed before its CI fix starts ends the wait without a fix or an agent failure",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixtureInstance = yield* instance;
        const setup = yield* scenario(3600);
        yield* Effect.gen(function* () {
          const engine = yield* RunEngine;
          const runId = yield* openWait(setup.timeoutSeconds);
          yield* Ref.set(
            setup.observed,
            CheckSnapshot.make({ pullRequestState: "open", head, state: "failure" }),
          );
          yield* Ref.set(setup.itemState, "CLOSED");

          yield* (yield* CiMonitor).reconcile(fixtureInstance, Option.none());

          const settled = yield* engine.inspect(runId);
          assert(settled.run.state._tag === "Canceled");
          assert.strictEqual(settled.run.state.reason._tag, "PullRequestClosed");
          const mutations = yield* Ref.get(setup.mutations);
          assert.deepStrictEqual(mutations, []);
          assert.strictEqual((yield* Ref.get(setup.tasks)).length, 1);
        }).pipe(Effect.provide(setup.runtime));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

const partialRun = FailedWorkflowRun.make({
  id: 42672750451,
  workflow: "CI",
  conclusion: "failure",
  url: `https://github.com/${repository}/actions/runs/42672750451`,
});

it.live(
  "a partially created workflow run under a success rollup needs the operator and starts no fix",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixtureInstance = yield* instance;
        const setup = yield* scenario(3600);
        yield* Effect.gen(function* () {
          const engine = yield* RunEngine;
          const runId = yield* openWait(setup.timeoutSeconds);
          yield* Ref.set(
            setup.workflowRuns,
            Effect.succeed(HeadWorkflowRunState.make({ failed: [partialRun], running: [] })),
          );
          yield* Ref.set(setup.failedChecks, []);
          yield* Ref.set(
            setup.observed,
            CheckSnapshot.make({ pullRequestState: "open", head, state: "success" }),
          );

          yield* (yield* CiMonitor).reconcile(fixtureInstance, Option.none());

          const failed = yield* engine.inspect(runId);
          assert.strictEqual(failed.run.state._tag, "Failed");
          const outcome = Option.getOrNull(failed.attempts.at(-1)?.outcome ?? Option.none());
          assert(outcome?._tag === "Failed");
          assert.strictEqual(outcome.failure._tag, "InfraFailure");
          assert.include(outcome.failure.message, "CI (run 42672750451, failure)");
          assert.include(outcome.failure.message, partialRun.url);
          assert.include(outcome.failure.message, "Rerun these workflow runs");
          const mutations = yield* Ref.get(setup.mutations);
          assert.deepStrictEqual(mutations, []);
          assert.strictEqual((yield* Ref.get(setup.tasks)).length, 1);
          const view = runView(failed, new Set(), declaredWorkers([]));
          assert.strictEqual(runNeedsAttention(view, false), true);
          // The CI-failed Attempt keeps the report of the Attempt that pushed the head; Run lists omit it.
          const projected = view.attempts.at(-1)?.outcome;
          assert(projected?._tag === "Failed");
          assert.isNotNull(projected.report);
          assert.isTrue(projected.report.startsWith("[usine:awaiting-ci]\n"));
          const listed = runSummaryView(
            summarizeRun(failed),
            new Set(),
            declaredWorkers([]),
          ).attempts.at(-1)?.outcome;
          assert(listed?._tag === "Failed");
          assert.isNull(listed.report);
        }).pipe(Effect.provide(setup.runtime));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

const runningRun = RunningWorkflowRun.make({
  id: 42672750451,
  workflow: "CI",
  status: "in_progress",
  url: `https://github.com/${repository}/actions/runs/42672750451`,
});

it.live("a workflow run that has not concluded keeps green CI waiting until the deadline", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixtureInstance = yield* instance;
      const setup = yield* scenario(1);
      yield* Effect.gen(function* () {
        const engine = yield* RunEngine;
        const monitor = yield* CiMonitor;
        const runId = yield* openWait(setup.timeoutSeconds);
        yield* Ref.set(
          setup.workflowRuns,
          Effect.succeed(HeadWorkflowRunState.make({ failed: [], running: [runningRun] })),
        );
        yield* Ref.set(
          setup.observed,
          CheckSnapshot.make({ pullRequestState: "open", head, state: "success" }),
        );

        yield* monitor.reconcile(fixtureInstance, Option.none());

        assert.strictEqual((yield* engine.inspect(runId)).run.state._tag, "AwaitingCi");
        assert.strictEqual((yield* Ref.get(setup.mutations)).length, 0);

        yield* Effect.sleep("1100 millis");
        yield* monitor.reconcile(fixtureInstance, Option.none());

        const timedOut = yield* engine.inspect(runId);
        assert.strictEqual(timedOut.run.state._tag, "Failed");
        const outcome = Option.getOrNull(timedOut.attempts.at(-1)?.outcome ?? Option.none());
        assert(outcome?._tag === "Failed");
        assert.include(outcome.failure.message, "CI (run 42672750451, in_progress)");
        assert.include(outcome.failure.message, runningRun.url);
        assert.strictEqual((yield* Ref.get(setup.mutations)).length, 0);
        assert.strictEqual((yield* Ref.get(setup.tasks)).length, 1);
      }).pipe(Effect.provide(setup.runtime));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

// The CI run on #1193 that GitHub Actions left queued with no jobs on 2026-11-11.
const queuedRun = RunningWorkflowRun.make({
  id: 43097310882,
  workflow: "CI",
  status: "queued",
  url: `https://github.com/${repository}/actions/runs/43097310882`,
});

const failedAttempt = (snapshot: RunSnapshot) => {
  const attempt = snapshot.attempts.at(-1) ?? assert.fail("missing attempt");
  const outcome = Option.getOrNull(attempt.outcome);
  assert(outcome?._tag === "Failed");
  return { attemptId: attempt.id, failure: outcome.failure };
};

it.live("a workflow run still queued at the deadline names the run and how to rerun it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixtureInstance = yield* instance;
      const setup = yield* scenario(1);
      yield* Effect.gen(function* () {
        const engine = yield* RunEngine;
        const monitor = yield* CiMonitor;
        const runId = yield* openWait(setup.timeoutSeconds);
        yield* Ref.set(
          setup.workflowRuns,
          Effect.succeed(HeadWorkflowRunState.make({ failed: [], running: [queuedRun] })),
        );
        yield* monitor.reconcile(fixtureInstance, Option.none());
        assert.strictEqual((yield* engine.inspect(runId)).run.state._tag, "AwaitingCi");

        yield* Effect.sleep("1100 millis");
        yield* monitor.reconcile(fixtureInstance, Option.none());

        const stalled = yield* engine.inspect(runId);
        assert(stalled.run.state._tag === "Failed");
        assert.isTrue(Option.isSome(stalled.run.state.unfinishedCi));
        const { failure } = failedAttempt(stalled);
        assert.strictEqual(failure._tag, "InfraFailure");
        assert.include(failure.message, "GitHub Actions didn't finish these workflow runs");
        assert.include(failure.message, `CI (run 43097310882, queued): ${queuedRun.url}`);
        assert.include(failure.message, "Push a commit to start new runs");
        assert.include(failure.message, "rerun these workflow runs once GitHub allows it");
        assert.include(failure.message, "apply the completion labels from Needs attention");
        // The pending jobs tell a stalled run apart from a slow or hung job.
        assert.include(
          failure.message,
          "test (web) has been running for 31 min; its last successful run took 6 min.",
        );
        assert.strictEqual(
          runView(stalled, new Set(), declaredWorkers([])).can.applyCiLabels.allowed,
          true,
        );
        assert.strictEqual((yield* Ref.get(setup.mutations)).length, 0);
        assert.strictEqual((yield* Ref.get(setup.tasks)).length, 1);
      }).pipe(Effect.provide(setup.runtime));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

// The jobs of CI run 43098104121 on 2026-11-11: the gate job failed because the jobs it needs
// stayed queued after GitHub Actions stalled.
const gateJobs = [
  job(gateJob.jobId, "ci", "completed", "failure"),
  job(9002, "static", "queued"),
  job(9003, "test (rest)", "queued"),
  job(9004, "test (web)", "completed", "success"),
];

const gateRun = (state: "concluded" | "running", others: Array<RunningWorkflowRun> = []) => {
  const fields = {
    id: gateRunId,
    workflow: "CI",
    url: `https://github.com/${repository}/actions/runs/${gateRunId}`,
    jobs: gateJobs,
  };
  return state === "concluded"
    ? HeadWorkflowRunState.make({
        failed: [FailedWorkflowRun.make({ ...fields, conclusion: "failure" })],
        running: others,
      })
    : HeadWorkflowRunState.make({
        failed: [],
        running: [RunningWorkflowRun.make({ ...fields, status: "in_progress" }), ...others],
      });
};

it.live("a failed gate job with queued siblings is incomplete CI and starts no fix", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixtureInstance = yield* instance;
      const setup = yield* scenario(1);
      yield* Effect.gen(function* () {
        const engine = yield* RunEngine;
        const monitor = yield* CiMonitor;
        const runId = yield* openWait(setup.timeoutSeconds);
        yield* Ref.set(
          setup.observed,
          CheckSnapshot.make({ pullRequestState: "open", head, state: "failure" }),
        );
        // While the run is still going, the queued jobs might start, so the wait goes on.
        yield* Ref.set(setup.workflowRuns, Effect.succeed(gateRun("running")));
        yield* monitor.reconcile(fixtureInstance, Option.none());
        assert.strictEqual((yield* engine.inspect(runId)).run.state._tag, "AwaitingCi");

        yield* Ref.set(setup.workflowRuns, Effect.succeed(gateRun("concluded")));
        // The queued jobs of the concluded run stay pending check runs, but they can't start.
        yield* Ref.set(setup.unfinishedChecks, [
          UnfinishedCheck.make({
            name: "static",
            actionsJob: Option.some(ActionsJobRef.make({ runId: gateRunId, jobId: 9002 })),
          }),
          UnfinishedCheck.make({
            name: "test (rest)",
            actionsJob: Option.some(ActionsJobRef.make({ runId: gateRunId, jobId: 9003 })),
          }),
        ]);
        yield* monitor.reconcile(fixtureInstance, Option.none());

        const incomplete = yield* engine.inspect(runId);
        assert(incomplete.run.state._tag === "Failed");
        assert.isTrue(Option.isSome(incomplete.run.state.unfinishedCi));
        const { failure } = failedAttempt(incomplete);
        assert.strictEqual(failure._tag, "InfraFailure");
        assert.include(
          failure.message,
          "CI (run 43098104121, failure; job ci failed while static, test (rest) didn't finish)",
        );
        assert.include(failure.message, "Rerun these workflow runs");
        assert.notInclude(failure.message, "CI failed: ci");
        assert.strictEqual((yield* Ref.get(setup.mutations)).length, 0);
        assert.strictEqual((yield* Ref.get(setup.tasks)).length, 1);
      }).pipe(Effect.provide(setup.runtime));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("a failed gate job whose siblings stay queued past the deadline is incomplete CI", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixtureInstance = yield* instance;
      const setup = yield* scenario(1);
      yield* Effect.gen(function* () {
        const engine = yield* RunEngine;
        const runId = yield* openWait(setup.timeoutSeconds);
        yield* Ref.set(
          setup.observed,
          CheckSnapshot.make({ pullRequestState: "open", head, state: "failure" }),
        );
        yield* Ref.set(setup.workflowRuns, Effect.succeed(gateRun("running")));
        yield* Effect.sleep("1100 millis");

        yield* (yield* CiMonitor).reconcile(fixtureInstance, Option.none());

        const incomplete = yield* engine.inspect(runId);
        assert.strictEqual(incomplete.run.state._tag, "Failed");
        const { failure } = failedAttempt(incomplete);
        // `CiIncomplete`, not the `CiTimedOut` of a run that Actions didn't finish.
        assert.include(failure.message, `GitHub Actions didn't run CI on head ${head} in full`);
        assert.notInclude(failure.message, "did not settle within");
        assert.include(failure.message, "CI (run 43098104121, in_progress; job ci failed");
        // The rollup is red, but the run still going lists its pending jobs.
        assert.include(
          failure.message,
          "test (web) has been running for 31 min; its last successful run took 6 min.",
        );
        assert.strictEqual((yield* Ref.get(setup.tasks)).length, 1);
      }).pipe(Effect.provide(setup.runtime));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("a gate failure from an earlier attempt of a rerun run keeps the wait pending", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixtureInstance = yield* instance;
      const setup = yield* scenario(1);
      yield* Effect.gen(function* () {
        const engine = yield* RunEngine;
        const monitor = yield* CiMonitor;
        const runId = yield* openWait(setup.timeoutSeconds);
        // Attempt 2 of the run hasn't created its gate job yet, so the latest `ci` check run is
        // attempt 1's failure.
        yield* Ref.set(
          setup.workflowRuns,
          Effect.succeed(
            HeadWorkflowRunState.make({
              failed: [],
              running: [
                RunningWorkflowRun.make({
                  id: gateRunId,
                  workflow: "CI",
                  status: "in_progress",
                  url: `https://github.com/${repository}/actions/runs/${gateRunId}`,
                  jobs: [job(9101, "static", "in_progress"), job(9102, "test (web)", "queued")],
                }),
              ],
            }),
          ),
        );
        yield* Ref.set(
          setup.observed,
          CheckSnapshot.make({ pullRequestState: "open", head, state: "failure" }),
        );

        yield* monitor.reconcile(fixtureInstance, Option.none());

        assert.strictEqual((yield* engine.inspect(runId)).run.state._tag, "AwaitingCi");
        assert.strictEqual((yield* Ref.get(setup.tasks)).length, 1);

        yield* Effect.sleep("1100 millis");
        yield* monitor.reconcile(fixtureInstance, Option.none());

        const stalled = yield* engine.inspect(runId);
        assert.strictEqual(stalled.run.state._tag, "Failed");
        const { failure } = failedAttempt(stalled);
        assert.include(failure.message, "GitHub Actions didn't finish these workflow runs");
        assert.include(failure.message, `CI (run ${gateRunId}, in_progress)`);
        assert.strictEqual((yield* Ref.get(setup.tasks)).length, 1);
      }).pipe(Effect.provide(setup.runtime));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("a rerun that concludes while the failed checks are read keeps the wait pending", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixtureInstance = yield* instance;
      const setup = yield* scenario(3600);
      yield* Effect.gen(function* () {
        const engine = yield* RunEngine;
        const runId = yield* openWait(setup.timeoutSeconds);
        // Attempt 2 of the run is going when the poll starts, and the latest `ci` check run is
        // still attempt 1's failure.
        yield* Ref.set(
          setup.workflowRuns,
          Effect.succeed(
            HeadWorkflowRunState.make({
              failed: [],
              running: [
                RunningWorkflowRun.make({
                  id: gateRunId,
                  workflow: "CI",
                  status: "in_progress",
                  url: `https://github.com/${repository}/actions/runs/${gateRunId}`,
                  jobs: [job(9101, "static", "completed", "success"), job(9102, "ci", "queued")],
                }),
              ],
            }),
          ),
        );
        // While the failed checks and their logs are read, attempt 2 concludes `success`, so the
        // run is no longer listed.
        yield* Ref.set(
          setup.duringFailures,
          Ref.set(
            setup.workflowRuns,
            Effect.succeed(HeadWorkflowRunState.make({ failed: [], running: [] })),
          ),
        );
        yield* Ref.set(
          setup.observed,
          CheckSnapshot.make({ pullRequestState: "open", head, state: "failure" }),
        );

        yield* (yield* CiMonitor).reconcile(fixtureInstance, Option.none());

        assert.strictEqual((yield* engine.inspect(runId)).run.state._tag, "AwaitingCi");
        assert.strictEqual((yield* Ref.get(setup.tasks)).length, 1);
      }).pipe(Effect.provide(setup.runtime));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

// Worker image run 43099999999 concluded with one failed build beside a queued one, so its failed
// check is exempt and the rollup is red while CI run 43098104121 goes on.
const workerImageRunId = 43099999999;
const workerImageRun = (status: string, jobs: ReadonlyArray<WorkflowJob> = []) =>
  RunningWorkflowRun.make({
    id: workerImageRunId,
    workflow: "Worker image",
    status,
    url: `https://github.com/${repository}/actions/runs/${workerImageRunId}`,
    jobs,
  });
const workerImageJob = ActionsJobRef.make({ runId: workerImageRunId, jobId: 8001 });
const partialWorkerImageRun = FailedWorkflowRun.make({
  id: workerImageRunId,
  workflow: "Worker image",
  conclusion: "failure",
  url: `https://github.com/${repository}/actions/runs/${workerImageRunId}`,
  jobs: [
    job(workerImageJob.jobId, "build (amd64)", "completed", "failure"),
    job(8002, "build (arm64)", "queued"),
  ],
});
const gateRunWithJobs = (jobs: ReadonlyArray<WorkflowJob>) =>
  HeadWorkflowRunState.make({
    failed: [partialWorkerImageRun],
    running: [
      RunningWorkflowRun.make({
        id: gateRunId,
        workflow: "CI",
        status: "in_progress",
        url: `https://github.com/${repository}/actions/runs/${gateRunId}`,
        jobs,
      }),
    ],
  });

it.live(
  "a gate job that fails while the failed checks are read, beside queued jobs, keeps the wait pending",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixtureInstance = yield* instance;
        const setup = yield* scenario(3600);
        yield* Effect.gen(function* () {
          const engine = yield* RunEngine;
          const monitor = yield* CiMonitor;
          const runId = yield* openWait(setup.timeoutSeconds);
          const failedGate = gateRunWithJobs(gateJobs);
          // The run read lists `ci` in progress, and `ci` fails while the failed checks are read.
          yield* Ref.set(
            setup.workflowRuns,
            Effect.succeed(
              gateRunWithJobs([
                job(gateJob.jobId, "ci", "in_progress"),
                job(9002, "static", "queued"),
                job(9003, "test (rest)", "queued"),
                job(9004, "test (web)", "completed", "success"),
              ]),
            ),
          );
          yield* Ref.set(
            setup.duringFailures,
            Ref.set(setup.workflowRuns, Effect.succeed(failedGate)),
          );
          yield* Ref.set(setup.failedChecks, [
            failedCheck("build (amd64)", workerImageJob),
            failedCheck("ci", gateJob),
          ]);
          yield* Ref.set(
            setup.observed,
            CheckSnapshot.make({ pullRequestState: "open", head, state: "failure" }),
          );

          yield* monitor.reconcile(fixtureInstance, Option.none());

          assert.strictEqual((yield* engine.inspect(runId)).run.state._tag, "AwaitingCi");
          assert.strictEqual((yield* Ref.get(setup.tasks)).length, 1);

          // The next poll reads the failed gate beside its queued jobs and keeps waiting.
          yield* monitor.reconcile(fixtureInstance, Option.none());

          assert.strictEqual((yield* engine.inspect(runId)).run.state._tag, "AwaitingCi");
          assert.strictEqual((yield* Ref.get(setup.tasks)).length, 1);
        }).pipe(Effect.provide(setup.runtime));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("a failed job named like a lone gate job in another workflow run starts the fix loop", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixtureInstance = yield* instance;
      const setup = yield* scenario(3600);
      yield* Effect.gen(function* () {
        const runId = yield* openWait(setup.timeoutSeconds);
        yield* Ref.set(setup.failedChecks, [
          failedCheck("ci", ActionsJobRef.make({ runId: 43097310882, jobId: 7001 })),
        ]);
        yield* Ref.set(setup.workflowRuns, Effect.succeed(gateRun("concluded")));
        yield* Ref.set(
          setup.observed,
          CheckSnapshot.make({ pullRequestState: "open", head, state: "failure" }),
        );

        yield* (yield* CiMonitor).reconcile(fixtureInstance, Option.none());

        const source = yield* (yield* RunEngine).inspect(runId);
        assert(source.run.state._tag === "HandedOff");
        assert.include(source.run.state.reason, "CI failed: ci.");
      }).pipe(Effect.provide(setup.runtime));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("at the deadline, CI that ran only in part also names every run that didn't finish", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixtureInstance = yield* instance;
      const setup = yield* scenario(1);
      yield* Effect.gen(function* () {
        const engine = yield* RunEngine;
        const runId = yield* openWait(setup.timeoutSeconds);
        // The second `pull_request` workflow stayed queued during the 2026-11-11 stall.
        yield* Ref.set(
          setup.workflowRuns,
          Effect.succeed(
            HeadWorkflowRunState.make({
              failed: [partialRun],
              running: [workerImageRun("queued")],
            }),
          ),
        );
        yield* Ref.set(setup.failedChecks, []);
        yield* Effect.sleep("1100 millis");

        yield* (yield* CiMonitor).reconcile(fixtureInstance, Option.none());

        const incomplete = yield* engine.inspect(runId);
        assert(incomplete.run.state._tag === "Failed");
        assert.isTrue(Option.isSome(incomplete.run.state.unfinishedCi));
        const { failure } = failedAttempt(incomplete);
        assert.strictEqual(failure._tag, "InfraFailure");
        assert.include(failure.message, `GitHub Actions didn't run CI on head ${head} in full`);
        assert.include(
          failure.message,
          `These workflow runs concluded without running in full: CI (run 42672750451, failure): ${partialRun.url}.`,
        );
        assert.include(
          failure.message,
          `GitHub Actions didn't finish these workflow runs within 1 seconds: Worker image (run ${workerImageRunId}, queued): https://github.com/${repository}/actions/runs/${workerImageRunId}.`,
        );
        assert.include(
          failure.message,
          "test (web) has been running for 31 min; its last successful run took 6 min.",
        );
        assert.strictEqual((yield* Ref.get(setup.mutations)).length, 0);
        assert.strictEqual((yield* Ref.get(setup.tasks)).length, 1);
      }).pipe(Effect.provide(setup.runtime));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "a run that ran only in part waits for another workflow run, whose failure then reaches the fix loop",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixtureInstance = yield* instance;
        const setup = yield* scenario(3600);
        yield* Effect.gen(function* () {
          const engine = yield* RunEngine;
          const monitor = yield* CiMonitor;
          const runId = yield* openWait(setup.timeoutSeconds);
          yield* Ref.set(
            setup.observed,
            CheckSnapshot.make({ pullRequestState: "open", head, state: "failure" }),
          );
          yield* Ref.set(
            setup.workflowRuns,
            Effect.succeed(
              gateRun("concluded", [
                workerImageRun("in_progress", [
                  job(workerImageJob.jobId, "build (amd64)", "in_progress"),
                  job(8002, "build (arm64)", "in_progress"),
                ]),
              ]),
            ),
          );

          yield* monitor.reconcile(fixtureInstance, Option.none());

          assert.strictEqual((yield* engine.inspect(runId)).run.state._tag, "AwaitingCi");
          assert.strictEqual((yield* Ref.get(setup.tasks)).length, 1);

          yield* Ref.set(setup.failedChecks, [
            failedCheck("ci", gateJob),
            failedCheck("build (amd64)", workerImageJob),
          ]);
          yield* Ref.set(
            setup.workflowRuns,
            Effect.succeed(
              gateRun("concluded", [
                workerImageRun("in_progress", [
                  job(workerImageJob.jobId, "build (amd64)", "completed", "failure"),
                  job(8002, "build (arm64)", "in_progress"),
                ]),
              ]),
            ),
          );
          yield* monitor.reconcile(fixtureInstance, Option.none());

          const source = yield* engine.inspect(runId);
          assert(source.run.state._tag === "HandedOff");
          assert.include(source.run.state.reason, "CI failed: ci, build (amd64).");
          yield* waitForFixTask(setup);
          assert.strictEqual((yield* Ref.get(setup.tasks)).length, 2);
        }).pipe(Effect.provide(setup.runtime));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "a run that ran only in part waits for a pending check outside Actions, whose failure then reaches the fix loop",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixtureInstance = yield* instance;
        const setup = yield* scenario(3600);
        yield* Effect.gen(function* () {
          const engine = yield* RunEngine;
          const monitor = yield* CiMonitor;
          const runId = yield* openWait(setup.timeoutSeconds);
          yield* Ref.set(
            setup.observed,
            CheckSnapshot.make({ pullRequestState: "open", head, state: "failure" }),
          );
          yield* Ref.set(setup.workflowRuns, Effect.succeed(gateRun("concluded")));
          yield* Ref.set(setup.unfinishedChecks, [
            UnfinishedCheck.make({ name: "external-ci" }),
            UnfinishedCheck.make({
              name: "static",
              actionsJob: Option.some(ActionsJobRef.make({ runId: gateRunId, jobId: 9002 })),
            }),
          ]);

          yield* monitor.reconcile(fixtureInstance, Option.none());

          assert.strictEqual((yield* engine.inspect(runId)).run.state._tag, "AwaitingCi");
          assert.strictEqual((yield* Ref.get(setup.tasks)).length, 1);

          yield* Ref.set(setup.unfinishedChecks, []);
          yield* Ref.set(setup.failedStatuses, ["external-ci"]);
          yield* monitor.reconcile(fixtureInstance, Option.none());

          const source = yield* engine.inspect(runId);
          assert(source.run.state._tag === "HandedOff");
          assert.include(source.run.state.reason, "CI failed: external-ci.");
          const fix = yield* engine.inspect(source.run.state.fixRunId);
          assert.strictEqual(fix.factoryDepth, 2);
          assert.include(fix.task, "external-ci\nBuild failed");
          yield* waitForFixTask(setup);
          assert.strictEqual((yield* Ref.get(setup.tasks)).length, 2);
        }).pipe(Effect.provide(setup.runtime));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "a check run that fails after the pending-check read, beside a lone failed gate, reaches the fix loop",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixtureInstance = yield* instance;
        const setup = yield* scenario(3600);
        yield* Effect.gen(function* () {
          const engine = yield* RunEngine;
          const monitor = yield* CiMonitor;
          const runId = yield* openWait(setup.timeoutSeconds);
          const name = "deploy-preview";
          yield* Ref.set(
            setup.observed,
            CheckSnapshot.make({ pullRequestState: "open", head, state: "failure" }),
          );
          yield* Ref.set(setup.workflowRuns, Effect.succeed(gateRun("concluded")));
          yield* Ref.set(setup.unfinishedChecks, [UnfinishedCheck.make({ name })]);
          // The check is still pending when its failure read returns, and fails right after it.
          yield* Ref.set(
            setup.afterFailures,
            Effect.all([
              Ref.set(setup.unfinishedChecks, []),
              Ref.set(setup.failedChecks, [failedCheck("ci", gateJob), failedCheck(name)]),
            ]),
          );

          yield* monitor.reconcile(fixtureInstance, Option.none());

          assert.strictEqual((yield* engine.inspect(runId)).run.state._tag, "AwaitingCi");
          assert.strictEqual((yield* Ref.get(setup.tasks)).length, 1);

          yield* monitor.reconcile(fixtureInstance, Option.none());

          const source = yield* engine.inspect(runId);
          assert(source.run.state._tag === "HandedOff");
          assert.include(source.run.state.reason, "CI failed: ci, deploy-preview.");
          yield* waitForFixTask(setup);
          assert.strictEqual((yield* Ref.get(setup.tasks)).length, 2);
        }).pipe(Effect.provide(setup.runtime));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("a refused commit-status read leaves CI that ran only in part to the check runs", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixtureInstance = yield* instance;
      const setup = yield* scenario(3600);
      yield* Effect.gen(function* () {
        const engine = yield* RunEngine;
        const runId = yield* openWait(setup.timeoutSeconds);
        yield* Ref.set(
          setup.observed,
          CheckSnapshot.make({ pullRequestState: "open", head, state: "failure" }),
        );
        yield* Ref.set(setup.workflowRuns, Effect.succeed(gateRun("concluded")));
        // GitHub answers the status read so without the `statuses` permission.
        yield* Ref.set(
          setup.statusReadFailure,
          Option.some(
            GitHubApiError.make({
              operation: "read-ci-checks",
              status: Option.some(403),
              message: "Resource not accessible by integration",
            }),
          ),
        );

        const { failures } = yield* (yield* CiMonitor).reconcile(fixtureInstance, Option.none());

        assert.deepStrictEqual(failures, []);
        const incomplete = yield* engine.inspect(runId);
        assert(incomplete.run.state._tag === "Failed");
        assert.isTrue(Option.isSome(incomplete.run.state.unfinishedCi));
        const { failure } = failedAttempt(incomplete);
        assert.include(failure.message, `GitHub Actions didn't run CI on head ${head} in full`);
        assert.strictEqual((yield* Ref.get(setup.mutations)).length, 0);
        assert.strictEqual((yield* Ref.get(setup.tasks)).length, 1);
      }).pipe(Effect.provide(setup.runtime));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "a transient unfinished-check read failure defers CI that ran only in part, and a failed status then reaches the fix loop",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixtureInstance = yield* instance;
        const setup = yield* scenario(3600);
        yield* Effect.gen(function* () {
          const engine = yield* RunEngine;
          const monitor = yield* CiMonitor;
          const runId = yield* openWait(setup.timeoutSeconds);
          yield* Ref.set(
            setup.observed,
            CheckSnapshot.make({ pullRequestState: "open", head, state: "failure" }),
          );
          yield* Ref.set(setup.workflowRuns, Effect.succeed(gateRun("concluded")));
          yield* Ref.set(setup.unfinishedChecks, [UnfinishedCheck.make({ name: "external-ci" })]);
          yield* Ref.set(
            setup.unfinishedReadFailure,
            Option.some(
              GitHubApiError.make({
                operation: "read-ci-checks",
                status: Option.some(502),
                message: "Bad gateway",
              }),
            ),
          );

          const first = yield* monitor.reconcile(fixtureInstance, Option.none());

          assert.deepStrictEqual(
            first.failures.map((failure) => failure.errorTag),
            ["GitHubApiError"],
          );
          assert.strictEqual((yield* engine.inspect(runId)).run.state._tag, "AwaitingCi");
          assert.strictEqual((yield* Ref.get(setup.tasks)).length, 1);

          yield* Ref.set(setup.unfinishedReadFailure, Option.none());
          yield* Ref.set(setup.unfinishedChecks, []);
          yield* Ref.set(setup.failedStatuses, ["external-ci"]);
          yield* monitor.reconcile(fixtureInstance, Option.none());

          const source = yield* engine.inspect(runId);
          assert(source.run.state._tag === "HandedOff");
          assert.include(source.run.state.reason, "CI failed: external-ci.");
          yield* waitForFixTask(setup);
          assert.strictEqual((yield* Ref.get(setup.tasks)).length, 2);
        }).pipe(Effect.provide(setup.runtime));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "a failed job beside a lone failed gate keeps its evidence over failed commit statuses",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixtureInstance = yield* instance;
        const setup = yield* scenario(3600);
        yield* Effect.gen(function* () {
          const engine = yield* RunEngine;
          const runId = yield* openWait(setup.timeoutSeconds);
          yield* Ref.set(setup.failedStatuses, ["external-ci"]);
          yield* Ref.set(setup.failedChecks, [
            failedCheck("ci", gateJob),
            failedCheck("build (amd64)", workerImageJob),
          ]);
          yield* Ref.set(
            setup.workflowRuns,
            Effect.succeed(
              gateRun("concluded", [
                workerImageRun("in_progress", [
                  job(workerImageJob.jobId, "build (amd64)", "completed", "failure"),
                  job(8002, "build (arm64)", "in_progress"),
                ]),
              ]),
            ),
          );
          yield* Ref.set(
            setup.observed,
            CheckSnapshot.make({ pullRequestState: "open", head, state: "failure" }),
          );

          yield* (yield* CiMonitor).reconcile(fixtureInstance, Option.none());

          const source = yield* engine.inspect(runId);
          assert(source.run.state._tag === "HandedOff");
          assert.include(source.run.state.reason, "CI failed: ci, build (amd64).");
          const fix = yield* engine.inspect(source.run.state.fixRunId);
          assert.include(fix.task, "TypeError: failing CI log");
          assert.notInclude(fix.task, "external-ci");
        }).pipe(Effect.provide(setup.runtime));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.live.each([
  {
    case: "two failed jobs beside a queued job",
    state: "concluded",
    jobs: [
      job(gateJob.jobId, "ci", "completed", "failure"),
      job(9002, "static", "queued"),
      job(9004, "test (web)", "completed", "failure"),
    ],
    outcome: "HandedOff",
  },
  {
    case: "a failed job beside a timed-out job and a queued job",
    state: "concluded",
    jobs: [
      job(gateJob.jobId, "ci", "completed", "failure"),
      job(9002, "static", "queued"),
      job(9003, "test (rest)", "completed", "timed_out"),
    ],
    outcome: "HandedOff",
  },
  {
    case: "one failed job beside a job left in progress",
    state: "concluded",
    jobs: [job(gateJob.jobId, "ci", "completed", "failure"), job(9002, "static", "in_progress")],
    outcome: "Failed",
  },
  {
    case: "one failed job beside a job in progress",
    state: "running",
    jobs: [job(gateJob.jobId, "ci", "completed", "failure"), job(9002, "static", "in_progress")],
    outcome: "HandedOff",
  },
  {
    case: "one failed job beside a waiting job",
    state: "running",
    jobs: [job(gateJob.jobId, "ci", "completed", "failure"), job(9002, "static", "waiting")],
    outcome: "AwaitingCi",
  },
] as const)(
  "a gate failure in a $state run with $case ends as $outcome",
  ({ state, jobs, outcome }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixtureInstance = yield* instance;
        const setup = yield* scenario(3600);
        yield* Effect.gen(function* () {
          const engine = yield* RunEngine;
          const runId = yield* openWait(setup.timeoutSeconds);
          const fields = {
            id: gateRunId,
            workflow: "CI",
            url: `https://github.com/${repository}/actions/runs/${gateRunId}`,
            jobs,
          };
          yield* Ref.set(
            setup.workflowRuns,
            Effect.succeed(
              state === "concluded"
                ? HeadWorkflowRunState.make({
                    failed: [FailedWorkflowRun.make({ ...fields, conclusion: "failure" })],
                    running: [],
                  })
                : HeadWorkflowRunState.make({
                    failed: [],
                    running: [RunningWorkflowRun.make({ ...fields, status: "in_progress" })],
                  }),
            ),
          );
          yield* Ref.set(
            setup.observed,
            CheckSnapshot.make({ pullRequestState: "open", head, state: "failure" }),
          );

          yield* (yield* CiMonitor).reconcile(fixtureInstance, Option.none());

          const source = yield* engine.inspect(runId);
          assert.strictEqual(source.run.state._tag, outcome);
          if (outcome === "HandedOff") yield* waitForFixTask(setup);
          assert.strictEqual((yield* Ref.get(setup.tasks)).length, outcome === "HandedOff" ? 2 : 1);
        }).pipe(Effect.provide(setup.runtime));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("a later green run on the same head applies the recorded labels and resolves the run", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixtureInstance = yield* instance;
      const setup = yield* scenario(1);
      yield* Effect.gen(function* () {
        const engine = yield* RunEngine;
        const monitor = yield* CiMonitor;
        const runId = yield* openWait(setup.timeoutSeconds);
        yield* Ref.set(
          setup.workflowRuns,
          Effect.succeed(HeadWorkflowRunState.make({ failed: [], running: [queuedRun] })),
        );
        yield* Effect.sleep("1100 millis");
        yield* monitor.reconcile(fixtureInstance, Option.none());
        const { attemptId } = yield* engine.inspect(runId).pipe(Effect.map(failedAttempt));

        // The rerun is still queued, so the labels wait.
        const pending = yield* Effect.flip(
          monitor.applyLabelsAfterGreen(runId, attemptId, Option.none()),
        );
        assert(pending._tag === "CiNotPassedError");
        assert.include(pending.message, `CI on head ${head} is still pending.`);

        yield* Ref.set(
          setup.observed,
          CheckSnapshot.make({ pullRequestState: "open", head, state: "success" }),
        );
        const unfinished = yield* Effect.flip(
          monitor.applyLabelsAfterGreen(runId, attemptId, Option.none()),
        );
        assert(unfinished._tag === "CiNotPassedError");
        assert.include(unfinished.message, "CI (run 43097310882, queued)");
        assert.strictEqual((yield* Ref.get(setup.mutations)).length, 0);

        // A rerun that concluded without running in full leaves CI unfinished, too.
        yield* Ref.set(
          setup.workflowRuns,
          Effect.succeed(HeadWorkflowRunState.make({ failed: [partialRun], running: [] })),
        );
        const partial = yield* Effect.flip(
          monitor.applyLabelsAfterGreen(runId, attemptId, Option.none()),
        );
        assert(partial._tag === "CiNotPassedError");
        assert.include(partial.message, `CI (run 42672750451, failure): ${partialRun.url}`);
        assert.strictEqual((yield* Ref.get(setup.mutations)).length, 0);

        yield* Ref.set(
          setup.workflowRuns,
          Effect.succeed(HeadWorkflowRunState.make({ failed: [], running: [] })),
        );
        yield* monitor.applyLabelsAfterGreen(runId, attemptId, Option.none());

        const resolved = yield* engine.inspect(runId);
        assert.isTrue(Option.contains(resolved.resolvedFailureAttemptId, attemptId));
        const view = runView(resolved, new Set(), declaredWorkers([]));
        assert.strictEqual(view.can.applyCiLabels.allowed, false);
        assert.strictEqual(runNeedsAttention(view, false), false);
        assert.deepStrictEqual(
          (yield* Ref.get(setup.mutations)).map(({ item, mutation }) => ({
            item,
            add: mutation.add,
            remove: mutation.remove,
          })),
          [{ item: 815, add: ["implemented"], remove: ["agent-in-progress"] }],
        );
        const again = yield* Effect.flip(
          monitor.applyLabelsAfterGreen(runId, attemptId, Option.none()),
        );
        assert.strictEqual(again._tag, "RunOperationRejectedError");
        assert.strictEqual((yield* Ref.get(setup.mutations)).length, 1);
        assert.strictEqual((yield* Ref.get(setup.tasks)).length, 1);
      }).pipe(Effect.provide(setup.runtime));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

// The development loop isn't configured when its Attempt ends, so the wait lacks its labels and
// Apply CI labels can't apply them either.
it.live("Apply CI labels on a wait without the loop's labels resolves it with a warning", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixtureInstance = yield* instance;
      const setup = yield* scenario(1, undefined, undefined, "prose", {});
      const warnings: Array<string> = [];
      const logger = Logger.make<unknown, void>(({ logLevel, message }) => {
        if (logLevel === "Warn") warnings.push(jsonKey(message));
      });
      yield* Effect.gen(function* () {
        const engine = yield* RunEngine;
        const monitor = yield* CiMonitor;
        const runId = yield* openWait(setup.timeoutSeconds);
        yield* Ref.set(
          setup.workflowRuns,
          Effect.succeed(HeadWorkflowRunState.make({ failed: [], running: [queuedRun] })),
        );
        yield* Effect.sleep("1100 millis");
        yield* monitor.reconcile(fixtureInstance, Option.none());
        const failed = yield* engine.inspect(runId);
        assert(failed.run.state._tag === "Failed");
        assert(Option.isSome(failed.run.state.unfinishedCi));
        assert.strictEqual(failed.run.state.unfinishedCi.value.loopLabels, "unconfigured");
        const { attemptId } = failedAttempt(failed);
        yield* Ref.set(
          setup.observed,
          CheckSnapshot.make({ pullRequestState: "open", head, state: "success" }),
        );
        yield* Ref.set(
          setup.workflowRuns,
          Effect.succeed(HeadWorkflowRunState.make({ failed: [], running: [] })),
        );
        warnings.length = 0;

        yield* monitor.applyLabelsAfterGreen(runId, attemptId, Option.none());

        const resolved = yield* engine.inspect(runId);
        assert.isTrue(Option.contains(resolved.resolvedFailureAttemptId, attemptId));
        assert.strictEqual((yield* Ref.get(setup.mutations)).length, 0);
        const warning = warnings.find((line) => line.includes("lack those of the Run's Loop"));
        assert.isDefined(warning);
        assert.include(warning, "loop development wasn't configured");
      }).pipe(Effect.provide(Layer.merge(setup.runtime, Logger.layer([logger]))));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("unreadable workflow runs leave Apply CI labels to the check rollup", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixtureInstance = yield* instance;
      const setup = yield* scenario(1);
      yield* Effect.gen(function* () {
        const engine = yield* RunEngine;
        const monitor = yield* CiMonitor;
        const runId = yield* openWait(setup.timeoutSeconds);
        // Workflow runs on a private repository need Actions access, which the App may lack.
        yield* Ref.set(
          setup.workflowRuns,
          Effect.fail(
            GitHubApiError.make({
              operation: "read-ci-checks",
              status: Option.some(403),
              message: "Resource not accessible by integration",
            }),
          ),
        );
        yield* Effect.sleep("1100 millis");
        yield* monitor.reconcile(fixtureInstance, Option.none());
        const timedOut = yield* engine.inspect(runId);
        assert(timedOut.run.state._tag === "Failed");
        assert.isTrue(Option.isSome(timedOut.run.state.unfinishedCi));
        const { attemptId } = failedAttempt(timedOut);

        const pending = yield* Effect.flip(
          monitor.applyLabelsAfterGreen(runId, attemptId, Option.none()),
        );
        assert(pending._tag === "CiNotPassedError");
        assert.include(pending.message, `CI on head ${head} is still pending.`);

        yield* Ref.set(
          setup.observed,
          CheckSnapshot.make({ pullRequestState: "open", head, state: "success" }),
        );
        yield* monitor.applyLabelsAfterGreen(runId, attemptId, Option.none());

        const resolved = yield* engine.inspect(runId);
        assert.isTrue(Option.contains(resolved.resolvedFailureAttemptId, attemptId));
        assert.deepStrictEqual(
          (yield* Ref.get(setup.mutations)).map(({ item, mutation }) => ({
            item,
            add: mutation.add,
            remove: mutation.remove,
          })),
          [{ item: 815, add: ["implemented"], remove: ["agent-in-progress"] }],
        );
      }).pipe(Effect.provide(setup.runtime));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("a new head after an unfinished CI wait leaves its labels unapplied", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixtureInstance = yield* instance;
      const setup = yield* scenario(1);
      yield* Effect.gen(function* () {
        const engine = yield* RunEngine;
        const monitor = yield* CiMonitor;
        const runId = yield* openWait(setup.timeoutSeconds);
        yield* Ref.set(
          setup.workflowRuns,
          Effect.succeed(HeadWorkflowRunState.make({ failed: [], running: [queuedRun] })),
        );
        yield* Effect.sleep("1100 millis");
        yield* monitor.reconcile(fixtureInstance, Option.none());
        const { attemptId } = yield* engine.inspect(runId).pipe(Effect.map(failedAttempt));
        const pushed = CommitSha.make("c".repeat(40));
        yield* Ref.set(
          setup.observed,
          CheckSnapshot.make({ pullRequestState: "open", head: pushed, state: "success" }),
        );

        const moved = yield* Effect.flip(
          monitor.applyLabelsAfterGreen(runId, attemptId, Option.none()),
        );

        assert(moved._tag === "CiNotPassedError");
        assert.include(moved.message, `moved from head ${head} to ${pushed}`);
        assert.strictEqual((yield* Ref.get(setup.mutations)).length, 0);
        assert.isTrue(Option.isNone((yield* engine.inspect(runId)).resolvedFailureAttemptId));
      }).pipe(Effect.provide(setup.runtime));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("green CI on a closed pull request after an unfinished CI wait applies no labels", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixtureInstance = yield* instance;
      const setup = yield* scenario(1);
      yield* Effect.gen(function* () {
        const engine = yield* RunEngine;
        const monitor = yield* CiMonitor;
        const runId = yield* openWait(setup.timeoutSeconds);
        yield* Ref.set(
          setup.workflowRuns,
          Effect.succeed(HeadWorkflowRunState.make({ failed: [], running: [queuedRun] })),
        );
        yield* Effect.sleep("1100 millis");
        yield* monitor.reconcile(fixtureInstance, Option.none());
        const { attemptId } = yield* engine.inspect(runId).pipe(Effect.map(failedAttempt));
        yield* Ref.set(
          setup.workflowRuns,
          Effect.succeed(HeadWorkflowRunState.make({ failed: [], running: [] })),
        );
        yield* Ref.set(
          setup.observed,
          CheckSnapshot.make({ pullRequestState: "closed", head, state: "success" }),
        );

        const applied = yield* Effect.result(
          monitor.applyLabelsAfterGreen(runId, attemptId, Option.none()),
        );

        assert(applied._tag === "Failure");
        assert(applied.failure._tag === "CiNotPassedError");
        assert.include(applied.failure.message, "was closed without a merge");
        assert.strictEqual((yield* Ref.get(setup.mutations)).length, 0);
        assert.isTrue(Option.isNone((yield* engine.inspect(runId)).resolvedFailureAttemptId));
      }).pipe(Effect.provide(setup.runtime));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("an earlier failed attempt doesn't apply the labels of a later unfinished CI wait", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixtureInstance = yield* instance;
      const fixturePayload = yield* payload;
      const setup = yield* scenario(
        1,
        undefined,
        Effect.succeed(
          StepResult.make({
            message: "Retried the pull request.",
            facts: [
              PullRequest.make({
                number: 815,
                url: new URL(fixturePayload.url),
                head: Option.some(head),
              }),
            ],
          }),
        ),
      );
      yield* Effect.gen(function* () {
        const engine = yield* RunEngine;
        const monitor = yield* CiMonitor;
        const runId = yield* openWait(setup.timeoutSeconds);
        yield* Ref.set(
          setup.workflowRuns,
          Effect.succeed(HeadWorkflowRunState.make({ failed: [], running: [queuedRun] })),
        );
        yield* Effect.sleep("1100 millis");
        yield* monitor.reconcile(fixtureInstance, Option.none());
        const earlier = yield* engine.inspect(runId).pipe(Effect.map(failedAttempt));

        yield* engine.retry(runId);
        yield* engine.inspect(runId).pipe(
          Effect.repeat({
            until: ({ run }) => run.state._tag === "AwaitingCi",
            schedule: Schedule.spaced("10 millis"),
          }),
          Effect.timeout("5 seconds"),
        );
        yield* Effect.sleep("1100 millis");
        yield* monitor.reconcile(fixtureInstance, Option.none());
        const later = yield* engine.inspect(runId).pipe(Effect.map(failedAttempt));
        assert.notStrictEqual(later.attemptId, earlier.attemptId);
        yield* Ref.set(
          setup.workflowRuns,
          Effect.succeed(HeadWorkflowRunState.make({ failed: [], running: [] })),
        );
        yield* Ref.set(
          setup.observed,
          CheckSnapshot.make({ pullRequestState: "open", head, state: "success" }),
        );

        const stale = yield* Effect.flip(
          monitor.applyLabelsAfterGreen(runId, earlier.attemptId, Option.none()),
        );

        assert.strictEqual(stale._tag, "RunOperationRejectedError");
        assert.strictEqual((yield* Ref.get(setup.mutations)).length, 0);

        yield* monitor.applyLabelsAfterGreen(runId, later.attemptId, Option.none());

        assert.deepStrictEqual(
          (yield* Ref.get(setup.mutations)).map(({ item, mutation }) => ({
            item,
            add: mutation.add,
            remove: mutation.remove,
          })),
          [{ item: 815, add: ["implemented"], remove: ["agent-in-progress"] }],
        );
      }).pipe(Effect.provide(setup.runtime));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("a rate-limited workflow-run read defers green CI", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixtureInstance = yield* instance;
      const setup = yield* scenario(3600);
      yield* Effect.gen(function* () {
        const runId = yield* openWait(setup.timeoutSeconds);
        yield* Ref.set(
          setup.workflowRuns,
          Effect.fail(
            GitHubRateLimitError.make({
              operation: "read-ci-checks",
              message: "secondary rate limit",
              retryAt: yield* DateTime.now,
            }),
          ),
        );
        yield* Ref.set(
          setup.observed,
          CheckSnapshot.make({ pullRequestState: "open", head, state: "success" }),
        );

        const result = yield* (yield* CiMonitor).reconcile(fixtureInstance, Option.none());

        assert.deepStrictEqual(
          result.failures.map(({ errorTag }) => errorTag),
          ["GitHubRateLimitError"],
        );
        assert.strictEqual((yield* (yield* RunEngine).inspect(runId)).run.state._tag, "AwaitingCi");
        assert.strictEqual((yield* Ref.get(setup.mutations)).length, 0);
      }).pipe(Effect.provide(setup.runtime));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("a conflicting head without checks starts one fix before the CI deadline", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixtureInstance = yield* instance;
      const setup = yield* scenario(3600);
      yield* Effect.gen(function* () {
        const engine = yield* RunEngine;
        const monitor = yield* CiMonitor;
        const sourceId = yield* openWait(setup.timeoutSeconds);
        yield* Ref.set(
          setup.observed,
          CheckSnapshot.make({ pullRequestState: "open", head, state: "conflict" }),
        );

        yield* monitor.reconcile(fixtureInstance, Option.none());

        yield* monitor.reconcile(fixtureInstance, Option.none());
        const source = yield* engine.inspect(sourceId);
        assert(source.run.state._tag === "HandedOff");
        assert.include(source.run.state.reason, "conflicts with its base branch");
        const fix = yield* engine.inspect(source.run.state.fixRunId);
        assert.strictEqual(fix.run.loop, loop.name);
        assert.include(fix.task, "CONFLICTING and no checks exist");
        assert.include(fix.task, "Merge the base branch");
        assert.include(fix.task, head);
        yield* engine.drain;

        assert.strictEqual((yield* Ref.get(setup.tasks)).length, 2);

        assert.strictEqual((yield* Ref.get(setup.mutations)).length, 0);
        assert.strictEqual(
          runNeedsAttention(runView(source, new Set(), declaredWorkers([])), false),
          false,
        );
      }).pipe(Effect.provide(setup.runtime));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

for (const { scenarioName, headFailures, baseResult, refunded, warning, status } of [
  {
    scenarioName: "every failed check also fails on the base",
    headFailures: ["test (web)"],
    baseResult: "failure",
    refunded: true,
  },
  {
    scenarioName: "the base has no failed checks",
    headFailures: ["test (web)"],
    baseResult: "clear",
    refunded: false,
  },
  {
    scenarioName: "only one of two failed checks fails on the base",
    headFailures: ["test (web)", "lint"],
    baseResult: "failure",
    refunded: false,
  },
  {
    scenarioName: "a commit status that the pull request broke also fails on the head",
    headFailures: ["test (web)"],
    baseResult: "failure",
    status: "head",
    refunded: false,
  },
  {
    scenarioName: "the failed check run and commit status both fail on the base",
    headFailures: ["test (web)"],
    baseResult: "failure",
    status: "both",
    refunded: true,
  },
  {
    scenarioName: "a status shares the check run's name but reports error on the base",
    headFailures: ["test (web)"],
    baseResult: "failure",
    status: "error",
    refunded: false,
  },
  {
    scenarioName: "GitHub refuses the head commit statuses",
    headFailures: ["test (web)"],
    baseResult: "failure",
    status: "refused",
    refunded: false,
    warning: "refused commit statuses",
  },
  {
    scenarioName: "check runs match but GitHub refuses the base statuses for a failed head status",
    headFailures: ["test (web)"],
    baseResult: "failure",
    status: "base-refused",
    refunded: false,
    warning: "refused commit statuses",
  },
  {
    scenarioName: "GitHub refuses the base checks",
    headFailures: ["test (web)"],
    baseResult: "refused",
    refunded: false,
    warning: "base checks are unreadable",
  },
  {
    scenarioName: "the base head is unavailable",
    headFailures: ["test (web)"],
    baseResult: "missing",
    refunded: false,
    warning: "base head is unavailable",
  },
]) {
  it.live(`red CI starts one ${refunded ? "refunded" : "charged"} fix when ${scenarioName}`, () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixtureInstance = yield* instance;
        const fixturePayload = yield* payload;
        const setup = yield* scenario(1);
        const warnings: Array<string> = [];
        const logger = Logger.make<unknown, void>(({ logLevel, message }) => {
          if (logLevel === "Warn") warnings.push(jsonKey(message));
        });
        yield* Effect.gen(function* () {
          const monitor = yield* CiMonitor;
          const engine = yield* RunEngine;
          const runId = yield* openWait(setup.timeoutSeconds);
          yield* Ref.set(
            setup.observed,
            CheckSnapshot.make({ pullRequestState: "open", head, state: "failure" }),
          );
          yield* Ref.set(
            setup.failedChecks,
            headFailures.map((name) => failedCheck(name)),
          );
          if (status === "head" || status === "both" || status === "base-refused")
            yield* Ref.set(setup.failedStatuses, ["external-ci"]);
          if (status === "both")
            yield* Ref.set(setup.baseStatuses, [failedStatus("external-ci", "failure")]);
          if (status === "error") {
            yield* Ref.set(setup.failedStatuses, ["test (web)"]);
            yield* Ref.set(setup.baseStatuses, [failedStatus("test (web)", "error")]);
          }
          if (status === "refused" || status === "base-refused")
            yield* Ref.set(
              status === "refused" ? setup.statusReadFailure : setup.baseStatusReadFailure,
              Option.some(
                GitHubApiError.make({
                  operation: "read-ci-checks",
                  status: Option.some(403),
                  message: "Forbidden",
                }),
              ),
            );
          if (baseResult === "missing") yield* Ref.set(setup.baseHead, Option.none());
          if (baseResult === "refused")
            yield* Ref.set(
              setup.baseFailures,
              Effect.fail(
                GitHubApiError.make({
                  operation: "read-ci-checks",
                  status: Option.some(403),
                  message: "Forbidden",
                }),
              ),
            );
          if (baseResult === "failure")
            yield* Ref.set(
              setup.baseFailures,
              Effect.succeed(new Set([ObservedCheckName.make("test (web)")])),
            );
          yield* Effect.sleep("1100 millis");

          yield* monitor.reconcile(fixtureInstance, Option.none());

          yield* monitor.reconcile(fixtureInstance, Option.none());
          const tasks = yield* waitForFixTask(setup);
          if (warning !== undefined) assert.include(warnings.join("\n"), warning);
          assert.include(tasks[1] ?? "", "test (web)");
          assert.strictEqual(
            tasks[1]?.includes(`also fail on the base branch at ${base}: test (web)`),
            refunded,
          );
          if (status === "both") assert.include(tasks[1] ?? "", "test (web), external-ci");
          assert.include(tasks[1] ?? "", "TypeError: failing CI log");
          assert.strictEqual(tasks.length, 2);
          const settled = yield* engine.inspect(runId);
          assert(settled.run.state._tag === "HandedOff");
          assert.strictEqual(settled.run.state.head, head);
          assert.strictEqual(settled.run.state.fixLoop, loop.name);
          const fix = yield* engine.inspect(settled.run.state.fixRunId);
          assert.strictEqual(fix.run.loop, loop.name);
          // The fix is triggered from the lane of the pull request as the failed CI left it.
          assert.deepStrictEqual(fix.lane, Option.some("In review"));
          const projected = runView(settled, new Set(), declaredWorkers([]));
          assert.strictEqual(runNeedsAttention(projected, false), false);

          assert.strictEqual((yield* Ref.get(setup.mutations)).length, 0);
          yield* engine.drain;
          const expressions = yield* ExpressionEngine;

          const another = yield* triggerSubmission(expressions, {
            source: gitHubPluginName,
            subject: Option.none(),
            factoryDepth: FactoryDepth.make(0),
            loop: LoopFile.make({ ...loop, maxCycles: CycleLimit.make(1) }),
            agent: agent.agent,
            dedupKey: DedupKey.make("another-fix"),
            cycleGeneration: CycleGeneration.make(0),
            itemKey: gitHubItemKey(repository, 815),
            lanes: Option.none(),
            labels: Option.none(),
            stream: { labels: true, subject: "item" },
            approvalNotes: noApprovalNotes,
            payload: fixturePayload,
            receivedAt: yield* DateTime.now,
            repository: fixtureInstance.config.repos[0] ?? assert.fail("missing repo"),
            revision: RepositoryRevision.make(head),
            task: AttemptTask.make("Fix again"),
          });

          const submitted = yield* engine.submit(another);
          assert.strictEqual(submitted._tag, refunded ? "Claimed" : "CycleBlocked");
          assert.strictEqual((yield* (yield* CycleBudgets).asks).length, refunded ? 0 : 1);
        }).pipe(Effect.provide(Layer.merge(setup.runtime, Logger.layer([logger]))));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );
}

it.live(
  "the loops' label changes for a passed CI survive an initial failure and successive CI fixes",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixtureInstance = yield* instance;
        const fixturePayload = yield* payload;
        const heads = [CommitSha.make("b".repeat(40)), CommitSha.make("c".repeat(40))];
        const completedFixes = yield* Ref.make(0);
        const fixGreen = LoopGreenLabels.make({
          add: [GitHubLabelName.make("ready-for-review")],
          remove: [GitHubLabelName.make("agent-review-findings")],
        });
        const configured = LoadedInstance.make({
          ...fixtureInstance,
          loops: [
            LoopFile.make({
              ...loop,
              ci: Option.some(CiPolicy.make({ fixLoop: loop.name, timeoutSeconds: 3600 })),
              labels: greenLabels(fixGreen),
            }),
            LoopFile.make({
              ...loop,
              name: LoopName.make("development"),
              ci: Option.some(CiPolicy.make({ fixLoop: loop.name, timeoutSeconds: 3600 })),
              labels: greenLabels(developmentGreen),
            }),
          ],
        });

        const setup = yield* scenario(
          3600,
          configured,
          Ref.updateAndGet(completedFixes, (count) => count + 1).pipe(
            Effect.map((count) => {
              const fixedHead = heads[count - 1] ?? assert.fail("unexpected fix attempt");
              return StepResult.make({
                message: `Pushed fix ${count}.`,
                facts: [
                  PullRequest.make({
                    number: 815,
                    url: new URL(fixturePayload.url),
                    head: Option.some(fixedHead),
                  }),
                ],
              });
            }),
          ),
          "handoff",
          { development: developmentGreen, [loop.name]: fixGreen },
        );
        yield* Effect.gen(function* () {
          const engine = yield* RunEngine;
          const monitor = yield* CiMonitor;
          let sourceId = yield* openWait(setup.timeoutSeconds);
          let failedHead = head;
          for (const fixedHead of heads) {
            yield* Ref.set(
              setup.observed,
              CheckSnapshot.make({ pullRequestState: "open", head: failedHead, state: "failure" }),
            );

            yield* monitor.reconcile(configured, Option.none());
            const source = yield* engine.inspect(sourceId);
            assert(source.run.state._tag === "HandedOff");
            sourceId = source.run.state.fixRunId;
            const fix = yield* engine.inspect(sourceId).pipe(
              Effect.repeat({
                until: ({ run }) => run.state._tag === "AwaitingCi",
                schedule: Schedule.spaced("10 millis"),
              }),
              Effect.timeout("5 seconds"),
            );
            assert(fix.run.state._tag === "AwaitingCi");
            assert.strictEqual(fix.run.state.handoff.head, fixedHead);

            assert.strictEqual((yield* Ref.get(setup.mutations)).length, 0);
            failedHead = fixedHead;
          }
          yield* Ref.set(
            setup.observed,
            CheckSnapshot.make({ pullRequestState: "open", head: failedHead, state: "success" }),
          );

          yield* monitor.reconcile(configured, Option.none());

          yield* monitor.reconcile(configured, Option.none());

          assert.strictEqual((yield* engine.inspect(sourceId)).run.state._tag, "Succeeded");

          assert.deepStrictEqual(
            (yield* Ref.get(setup.mutations)).map(({ item, mutation }) => ({
              item,
              add: mutation.add,
              remove: mutation.remove,
            })),
            [
              { item: 815, add: ["implemented"], remove: ["agent-in-progress"] },
              { item: 815, add: ["ready-for-review"], remove: ["agent-review-findings"] },
            ],
          );

          assert.strictEqual((yield* Ref.get(setup.tasks)).length, 3);
        }).pipe(Effect.provide(setup.runtime));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

// The development loop isn't configured when its Attempt ends. The fix inherits that its wait lacks
// the development loop's labels, so green CI on the fix asks for them.
it.live("a CI fix of a wait without the loop's labels keeps them missing at green CI", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixtureInstance = yield* instance;
      const fixturePayload = yield* payload;
      const fixedHead = CommitSha.make("b".repeat(40));
      const fixGreen = LoopGreenLabels.make({ add: [GitHubLabelName.make("ready-for-review")] });
      const configured = LoadedInstance.make({
        ...fixtureInstance,
        loops: [
          LoopFile.make({
            ...loop,
            ci: Option.some(CiPolicy.make({ fixLoop: loop.name, timeoutSeconds: 3600 })),
            labels: greenLabels(fixGreen),
          }),
        ],
      });
      const setup = yield* scenario(
        3600,
        configured,
        Effect.succeed(
          StepResult.make({
            message: "Pushed a fix.",
            facts: [
              PullRequest.make({
                number: 815,
                url: new URL(fixturePayload.url),
                head: Option.some(fixedHead),
              }),
            ],
          }),
        ),
        "handoff",
        { [loop.name]: fixGreen },
      );
      yield* Effect.gen(function* () {
        const engine = yield* RunEngine;
        const monitor = yield* CiMonitor;
        const sourceId = yield* openWait(setup.timeoutSeconds);
        yield* Ref.set(
          setup.observed,
          CheckSnapshot.make({ pullRequestState: "open", head, state: "failure" }),
        );

        yield* monitor.reconcile(configured, Option.none());

        const source = yield* engine.inspect(sourceId);
        assert(source.run.state._tag === "HandedOff");
        const fixId = source.run.state.fixRunId;
        const waiting = yield* engine.inspect(fixId).pipe(
          Effect.repeat({
            until: ({ run }) => run.state._tag === "AwaitingCi",
            schedule: Schedule.spaced("10 millis"),
          }),
          Effect.timeout("5 seconds"),
        );
        assert(waiting.run.state._tag === "AwaitingCi");
        assert.strictEqual(waiting.run.state.handoff.loopLabels, "unconfigured");
        assert.deepStrictEqual(
          waiting.run.state.handoff.missingLabelsOf,
          Option.some(LoopName.make("development")),
        );
        yield* Ref.set(
          setup.observed,
          CheckSnapshot.make({ pullRequestState: "open", head: fixedHead, state: "success" }),
        );

        yield* monitor.reconcile(configured, Option.none());

        const settled = yield* engine.inspect(fixId);
        assert.strictEqual(settled.run.state._tag, "Failed");
        assert.isTrue(runNeedsAttention(runView(settled, new Set(), declaredWorkers([])), false));
        const outcome = Option.getOrNull(settled.attempts.at(-1)?.outcome ?? Option.none());
        assert(outcome?._tag === "Failed" && outcome.failure._tag === "MissingLabelsFailure");
        assert.include(
          outcome.failure.message,
          "loop development, whose run this run's CI fix continues, wasn't configured",
        );
        assert.deepStrictEqual(
          (yield* Ref.get(setup.mutations)).map(({ item, mutation }) => ({
            item,
            add: mutation.add,
            remove: mutation.remove,
          })),
          [{ item: 815, add: ["ready-for-review"], remove: [] }],
        );
      }).pipe(Effect.provide(setup.runtime));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("a pending check timeout records infrastructure failure with job diagnostics", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixtureInstance = yield* instance;
      const setup = yield* scenario(1);
      yield* Effect.gen(function* () {
        const runId = yield* openWait(setup.timeoutSeconds);
        yield* Ref.set(
          setup.workflowRuns,
          Effect.succeed(HeadWorkflowRunState.make({ failed: [], running: [runningRun] })),
        );
        yield* Effect.sleep("1100 millis");

        yield* (yield* CiMonitor).reconcile(fixtureInstance, Option.none());

        const failed = yield* (yield* RunEngine).inspect(runId);
        assert.strictEqual(failed.run.state._tag, "Failed");
        const outcome = Option.getOrNull(failed.attempts.at(-1)?.outcome ?? Option.none());
        assert(outcome?._tag === "Failed");
        assert.strictEqual(outcome.failure._tag, "InfraFailure");
        assert.include(
          outcome.failure.message,
          `CI (run 42672750451, in_progress): ${runningRun.url}`,
        );
        assert.include(
          outcome.failure.message,
          "test (web) has been running for 31 min; its last successful run took 6 min. test (lint) is running with no recorded start time; no previous successful duration is available. test (server) is queued. 2 more pending checks are not listed.",
        );
        const mutations = yield* Ref.get(setup.mutations);
        assert.deepStrictEqual(mutations, []);

        assert.strictEqual((yield* Ref.get(setup.tasks)).length, 1);
      }).pipe(Effect.provide(setup.runtime));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a pending diagnostic read that never finishes still settles the CI timeout", () =>
  Effect.gen(function* () {
    const fixtureInstance = yield* instance;
    const setup = yield* scenario(1);
    yield* Effect.gen(function* () {
      const engine = yield* RunEngine;
      const runId = yield* TestClock.withLive(openWait(setup.timeoutSeconds));
      const waiting = yield* engine.inspect(runId);
      const endedAt = waiting.attempts.at(-1)?.endedAt ?? Option.none();
      assert(Option.isSome(endedAt));
      const timedOutAt = DateTime.toEpochMillis(endedAt.value) + 1001;
      yield* TestClock.setTime(timedOutAt);
      yield* Ref.set(setup.pendingStalled, true);
      const reconcile = yield* (yield* CiMonitor)
        .reconcile(fixtureInstance, Option.none())
        .pipe(Effect.forkChild);
      yield* Deferred.await(setup.pendingStarted);
      const historyDeadline = yield* Ref.get(setup.pendingHistoryDeadline);
      assert(Option.isSome(historyDeadline));
      assert.strictEqual(DateTime.toEpochMillis(historyDeadline.value), timedOutAt + 7000);
      yield* TestClock.adjust("10 seconds");
      const result = yield* Fiber.join(reconcile).pipe(
        Effect.timeout("1 second"),
        TestClock.withLive,
      );
      assert.deepStrictEqual(result.failures, []);
      const failed = yield* engine.inspect(runId);
      assert.strictEqual(failed.run.state._tag, "Failed");
      const outcome = Option.getOrNull(failed.attempts.at(-1)?.outcome ?? Option.none());
      assert(outcome?._tag === "Failed");
      assert.strictEqual(outcome.failure._tag, "InfraFailure");
      assert.include(outcome.failure.message, "Pending job diagnostics are unavailable.");
      const mutations = yield* Ref.get(setup.mutations);
      assert.deepStrictEqual(mutations, []);
      assert.strictEqual((yield* Ref.get(setup.tasks)).length, 1);
    }).pipe(Effect.provide(setup.runtime));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "a workflow-run read that never finishes at the deadline still settles the CI timeout",
  () =>
    Effect.gen(function* () {
      const fixtureInstance = yield* instance;
      const setup = yield* scenario(1);
      yield* Effect.gen(function* () {
        const engine = yield* RunEngine;
        const runId = yield* TestClock.withLive(openWait(setup.timeoutSeconds));
        const waiting = yield* engine.inspect(runId);
        const endedAt = waiting.attempts.at(-1)?.endedAt ?? Option.none();
        assert(Option.isSome(endedAt));
        yield* TestClock.setTime(DateTime.toEpochMillis(endedAt.value) + 1001);
        const started = yield* Deferred.make<void>();
        yield* Ref.set(
          setup.workflowRuns,
          Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
        );
        const reconcile = yield* (yield* CiMonitor)
          .reconcile(fixtureInstance, Option.none())
          .pipe(Effect.forkChild);
        yield* Deferred.await(started);
        yield* TestClock.adjust("10 seconds");
        const result = yield* Fiber.join(reconcile).pipe(
          Effect.timeout("1 second"),
          TestClock.withLive,
        );
        assert.deepStrictEqual(result.failures, []);
        const failed = yield* engine.inspect(runId);
        assert.strictEqual(failed.run.state._tag, "Failed");
        const { failure } = failedAttempt(failed);
        assert.strictEqual(failure._tag, "InfraFailure");
        assert.include(failure.message, "test (web) has been running for 31 min");
        assert.strictEqual((yield* Ref.get(setup.mutations)).length, 0);
      }).pipe(Effect.provide(setup.runtime));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("CI fixes from their own loop are admitted before the source hands off", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixtureInstance = yield* instance;
      const setup = yield* scenario(3600);
      yield* Effect.gen(function* () {
        const sourceId = yield* openWait(setup.timeoutSeconds, true);
        yield* Ref.set(
          setup.observed,
          CheckSnapshot.make({ pullRequestState: "open", head, state: "failure" }),
        );

        yield* (yield* CiMonitor).reconcile(fixtureInstance, Option.none());
        yield* Ref.get(setup.tasks).pipe(
          Effect.repeat({
            until: (all) => all.length === 2,
            schedule: Schedule.spaced("10 millis"),
          }),
          Effect.timeout("5 seconds"),
        );
        yield* (yield* RunEngine).drain;

        assert.strictEqual((yield* Ref.get(setup.tasks)).length, 2);

        const source = yield* (yield* RunEngine).inspect(sourceId);
        assert.strictEqual(source.run.state._tag, "HandedOff");
      }).pipe(Effect.provide(setup.runtime));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("an exhausted fix-loop budget leaves a failed source run needing attention", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixtureInstance = yield* instance;
      const limited = LoadedInstance.make({
        ...fixtureInstance,
        loops: [LoopFile.make({ ...loop, maxCycles: CycleLimit.make(1) })],
      });
      const setup = yield* scenario(3600, limited);
      yield* Effect.gen(function* () {
        const runId = yield* openWait(setup.timeoutSeconds, true);
        yield* Ref.set(
          setup.observed,
          CheckSnapshot.make({ pullRequestState: "open", head, state: "failure" }),
        );

        yield* (yield* CiMonitor).reconcile(limited, Option.none());

        const source = yield* (yield* RunEngine).inspect(runId);
        assert.strictEqual(source.run.state._tag, "Failed");
        const projected = runView(source, new Set(), declaredWorkers([]));
        assert.strictEqual(runNeedsAttention(projected, false), true);

        assert.strictEqual((yield* (yield* CycleBudgets).asks).length, 1);

        assert.strictEqual((yield* Ref.get(setup.tasks)).length, 1);
      }).pipe(Effect.provide(setup.runtime));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("a failed admission of replayed CI fixes does not fail the CI poll", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixtureInstance = yield* instance;
      const limited = LoadedInstance.make({
        ...fixtureInstance,
        loops: [LoopFile.make({ ...loop, maxCycles: CycleLimit.make(1) })],
      });
      const setup = yield* scenario(3600, limited);
      const failingAdmission = Layer.effect(
        RunEngine,
        Effect.map(RunEngine, (engine) =>
          RunEngine.of({
            ...engine,
            admitCiFixes: Effect.fail(
              EnginePersistenceError.make({ operation: "list pending queues", cause: "locked" }),
            ),
          }),
        ),
      ).pipe(Layer.provide(setup.dependencies));
      const runtime = CiMonitor.layer.pipe(
        Layer.provide(failingAdmission),
        Layer.provideMerge(setup.dependencies),
      );
      yield* Effect.gen(function* () {
        const budgets = yield* CycleBudgets;
        const monitor = yield* CiMonitor;
        yield* openWait(setup.timeoutSeconds, true);
        yield* Ref.set(
          setup.observed,
          CheckSnapshot.make({ pullRequestState: "open", head, state: "failure" }),
        );
        yield* monitor.reconcile(limited, Option.none());
        const ask = (yield* budgets.asks)[0] ?? assert.fail("missing cycle ask");
        yield* budgets.reset(
          ask.id,
          Event.make({
            id: EventId.make("reset-failed-admission"),
            dedupKey: DedupKey.make("reset-failed-admission"),
            receivedAt: yield* DateTime.now,
            payload: {},
          }),
        );
        assert.strictEqual((yield* budgets.pendingResets).length, 1);

        const cycle = yield* monitor.reconcile(limited, Option.none());

        assert.deepStrictEqual(cycle.failures, []);
        // The reset is marked seen though the admission failed, so polling isn't held by it.
        const seen = yield* budgets.pendingResets;
        assert.deepStrictEqual(
          seen.map(({ ciSeen }) => ciSeen),
          [true],
        );
      }).pipe(Effect.provide(runtime));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("a pending cycle reset admits only the queued CI fixes, without a full reconcile", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixtureInstance = yield* instance;
      const limited = LoadedInstance.make({
        ...fixtureInstance,
        loops: [LoopFile.make({ ...loop, maxCycles: CycleLimit.make(1) })],
      });
      const setup = yield* scenario(3600, limited);
      const admissions = yield* Ref.make(0);
      // Whether each pending reset was marked seen when an admission started.
      const seenAtAdmission = yield* Ref.make<ReadonlyArray<ReadonlyArray<boolean>>>([]);
      const narrowAdmission = Layer.effect(
        RunEngine,
        Effect.gen(function* () {
          const engine = yield* RunEngine;
          const budgets = yield* CycleBudgets;
          return RunEngine.of({
            ...engine,
            reconcile: Effect.die("CiMonitor ran a full reconcile"),
            admitCiFixes: Ref.update(admissions, (count) => count + 1).pipe(
              Effect.andThen(budgets.pendingResets),
              Effect.flatMap((pending) =>
                Ref.update(seenAtAdmission, (all) => [...all, pending.map(({ ciSeen }) => ciSeen)]),
              ),
              Effect.orDie,
              Effect.andThen(engine.admitCiFixes),
            ),
          });
        }),
      ).pipe(Layer.provide(setup.dependencies));
      const runtime = CiMonitor.layer.pipe(
        Layer.provide(narrowAdmission),
        Layer.provideMerge(setup.dependencies),
      );
      yield* Effect.gen(function* () {
        const budgets = yield* CycleBudgets;
        const monitor = yield* CiMonitor;
        yield* openWait(setup.timeoutSeconds, true);
        yield* Ref.set(
          setup.observed,
          CheckSnapshot.make({ pullRequestState: "open", head, state: "failure" }),
        );
        yield* monitor.reconcile(limited, Option.none());
        const beforeReset = yield* Ref.get(admissions);
        assert.strictEqual(beforeReset, 0);
        const ask = (yield* budgets.asks)[0] ?? assert.fail("missing cycle ask");
        yield* budgets.reset(
          ask.id,
          Event.make({
            id: EventId.make("reset-narrow-admission"),
            dedupKey: DedupKey.make("reset-narrow-admission"),
            receivedAt: yield* DateTime.now,
            payload: {},
          }),
        );

        const cycle = yield* monitor.reconcile(limited, Option.none());

        assert.deepStrictEqual(cycle.failures, []);
        const afterReset = yield* Ref.get(admissions);
        assert.strictEqual(afterReset, 1);
        // The reset is marked seen only after its replayed fixes are admitted, so polling can't
        // acknowledge it first.
        const atAdmission = yield* Ref.get(seenAtAdmission);
        assert.deepStrictEqual(atAdmission, [[false]]);
        const seen = yield* budgets.pendingResets;
        assert.deepStrictEqual(
          seen.map(({ ciSeen }) => ciSeen),
          [true],
        );
      }).pipe(Effect.provide(runtime));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("a cycle reset revokes a blocked CI fix when the PR moves to a failing head", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixtureInstance = yield* instance;
      const limited = LoadedInstance.make({
        ...fixtureInstance,
        loops: [LoopFile.make({ ...loop, maxCycles: CycleLimit.make(1) })],
      });
      const setup = yield* scenario(3600, limited);
      yield* Effect.gen(function* () {
        const engine = yield* RunEngine;
        const budgets = yield* CycleBudgets;
        const reader = yield* RunReader;
        yield* openWait(setup.timeoutSeconds, true);
        yield* Ref.set(
          setup.observed,
          CheckSnapshot.make({ pullRequestState: "open", head, state: "failure" }),
        );
        yield* (yield* CiMonitor).reconcile(limited, Option.none());
        const ask = (yield* budgets.asks)[0] ?? assert.fail("missing cycle ask");
        const blocked = ask.blocks[0] ?? assert.fail("missing CI block");
        assert.strictEqual((yield* Ref.get(setup.tasks)).length, 1);

        yield* Ref.set(
          setup.observed,
          CheckSnapshot.make({
            pullRequestState: "open",
            head: CommitSha.make("c".repeat(40)),
            state: "failure",
          }),
        );
        const replayed = yield* budgets.reset(
          ask.id,
          Event.make({
            id: EventId.make("reset-superseded-ci-fix"),
            dedupKey: DedupKey.make("reset-superseded-ci-fix"),
            receivedAt: yield* DateTime.now,
            payload: {},
          }),
        );
        assert.deepStrictEqual(replayed, [blocked.eventId]);

        yield* engine.reconcile;
        yield* engine.drain;
        const fixId = yield* reader.runForEvent(DedupKey.make(blocked.eventId));
        assert(Option.isNone(fixId));
        assert.strictEqual((yield* Ref.get(setup.tasks)).length, 1);
        const remainingAsks = yield* budgets.asks;
        assert.deepStrictEqual(remainingAsks, []);

        yield* engine.reconcile;
        yield* engine.drain;
        const laterFixId = yield* reader.runForEvent(DedupKey.make(blocked.eventId));
        assert(Option.isNone(laterFixId));
        assert.strictEqual((yield* Ref.get(setup.tasks)).length, 1);
      }).pipe(Effect.provide(setup.runtime));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

const blockedFixInstance = (approval: "none" | "required") =>
  Effect.gen(function* () {
    const fixtureInstance = yield* instance;
    return LoadedInstance.make({
      ...fixtureInstance,
      loops: [
        LoopFile.make({
          ...loop,
          maxCycles: CycleLimit.make(1),
          trigger: Trigger.make({
            on: pullRequestStream.name,
            if: Source.make(
              'item.state == "OPEN" && !item.merged && item.labels.nodes.exists(label, label.name == "agent-review-findings")',
            ),
          }),
          approval,
        }),
      ],
    });
  });

type CiScenario = Effect.Success<ReturnType<typeof scenario>>;

/**
 * Reconciles CI for `polled`, as the core's CI fiber does, then polls it, as the GitHub source
 * does, so that the CI fixes replayed by a reset are admitted before the poll reads the reset.
 */
const pollAfterCi = (polled: LoadedInstance) =>
  Effect.gen(function* () {
    yield* (yield* CiMonitor).reconcile(polled, Option.none());
    return yield* (yield* TestPolling).poll(polled);
  });

const withPolling = (setup: CiScenario) =>
  testPollingLayer().pipe(
    Layer.provide(gitHubHostOverStore),
    Layer.provide(intakeLayer),
    Layer.provideMerge(Layer.merge(setup.runtime, inertGitHubLabelWriterLayer)),
  );

// Blocks a CI fix on the item's one-cycle budget, polls without the trigger label, and resets the
// budget, which replays the fix.
const resetBlockedCiFix = (setup: CiScenario, limited: LoadedInstance) =>
  Effect.gen(function* () {
    const budgets = yield* CycleBudgets;
    yield* openWait(setup.timeoutSeconds, true);
    yield* Ref.set(
      setup.observed,
      CheckSnapshot.make({ pullRequestState: "open", head, state: "failure" }),
    );
    yield* (yield* CiMonitor).reconcile(limited, Option.none());
    const ask = (yield* budgets.asks)[0] ?? assert.fail("missing cycle ask");
    const blocked = ask.blocks[0] ?? assert.fail("missing CI block");
    const answer = Event.make({
      id: EventId.make("reset-ci-fix"),
      dedupKey: DedupKey.make("reset-ci-fix"),
      receivedAt: yield* DateTime.now,
      payload: {},
    });
    assert.deepStrictEqual((yield* pollAfterCi(limited)).failures, []);
    yield* budgets.reset(ask.id, answer);
    return { ask, blocked, answer };
  });

// Answers the reset again, which replays nothing, and checks that `tasks` attempts ran.
const answerResetAgain = (
  setup: CiScenario,
  limited: LoadedInstance,
  reset: Effect.Success<ReturnType<typeof resetBlockedCiFix>>,
  tasks: number,
) =>
  Effect.gen(function* () {
    const budgets = yield* CycleBudgets;
    yield* (yield* RunEngine).drain;
    yield* budgets.reset(reset.ask.id, reset.answer);
    yield* (yield* CiMonitor).reconcile(limited, Option.none());
    assert.strictEqual((yield* Ref.get(setup.tasks)).length, tasks);
    const remainingAsks = yield* budgets.asks;
    assert.deepStrictEqual(remainingAsks, []);
  });

it.live.each(["CLOSED", "gone"] as const)(
  "a cycle reset revokes a replayed CI fix waiting for approval when its pull request is %s",
  (state) =>
    Effect.scoped(
      Effect.gen(function* () {
        const limited = yield* blockedFixInstance("required");
        const setup = yield* scenario(3600, limited);
        yield* Effect.gen(function* () {
          const engine = yield* RunEngine;
          const reader = yield* RunReader;
          const reset = yield* resetBlockedCiFix(setup, limited);
          yield* engine.reconcile;
          const fixId = yield* reader.runForEvent(DedupKey.make(reset.blocked.eventId));
          assert(Option.isSome(fixId));
          yield* engine.inspect(fixId.value).pipe(
            Effect.repeat({
              until: ({ run }) => run.state._tag === "Waiting",
              schedule: Schedule.spaced("10 millis"),
            }),
            Effect.timeout("5 seconds"),
          );
          yield* Ref.set(setup.itemState, state);

          assert.deepStrictEqual((yield* pollAfterCi(limited)).failures, []);
          yield* answerResetAgain(setup, limited, reset, 1);
          const revoked = yield* engine.inspect(fixId.value);
          assert(revoked.run.state._tag === "Canceled");
          assert.strictEqual(revoked.run.state.reason._tag, "Revoked");
          assert.deepStrictEqual(revoked.attempts, []);
        }).pipe(Effect.provide(withPolling(setup)));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "a cycle reset drops a replayed CI fix without opening a run when the recheck finds superseded checks",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const limited = yield* blockedFixInstance("none");
        const setup = yield* scenario(3600, limited);
        yield* Effect.gen(function* () {
          const reset = yield* resetBlockedCiFix(setup, limited);
          yield* Ref.set(
            setup.observed,
            CheckSnapshot.make({
              pullRequestState: "open",
              head: CommitSha.make("c".repeat(40)),
              state: "success",
            }),
          );

          assert.deepStrictEqual((yield* pollAfterCi(limited)).failures, []);
          yield* answerResetAgain(setup, limited, reset, 1);
          const fixId = yield* (yield* RunReader).runForEvent(DedupKey.make(reset.blocked.eventId));
          assert(Option.isNone(fixId));
        }).pipe(Effect.provide(withPolling(setup)));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "polling reads a cycle reset only after a CI reconcile has admitted the CI fix it replayed",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const limited = yield* blockedFixInstance("none");
        const setup = yield* scenario(3600, limited);
        yield* Effect.gen(function* () {
          const budgets = yield* CycleBudgets;
          const reader = yield* RunReader;
          const polling = yield* TestPolling;
          const reset = yield* resetBlockedCiFix(setup, limited);
          const fixOf = reader.runForEvent(DedupKey.make(reset.blocked.eventId));

          // No CI reconcile has run since the reset: the poll leaves it pending.
          const before = yield* polling.poll(limited);
          assert.deepStrictEqual(before.failures, []);
          const unseen = yield* budgets.pendingResets;
          assert.deepStrictEqual(
            unseen.map(({ ciSeen }) => ciSeen),
            [false],
          );
          const unadmitted = yield* fixOf;
          assert(Option.isNone(unadmitted));

          // The reconcile admits the replayed fix, then marks the reset seen.
          yield* (yield* CiMonitor).reconcile(limited, Option.none());
          const admitted = yield* fixOf;
          assert(Option.isSome(admitted));
          const seen = yield* budgets.pendingResets;
          assert.deepStrictEqual(
            seen.map(({ ciSeen }) => ciSeen),
            [true],
          );

          const after = yield* polling.poll(limited);
          assert.deepStrictEqual(after.failures, []);
          const remaining = yield* budgets.pendingResets;
          assert.deepStrictEqual(remaining, []);
        }).pipe(Effect.provide(withPolling(setup)));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("a cycle reset opens a replayed CI fix without a trigger label once it is approved", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const limited = yield* blockedFixInstance("required");
      const setup = yield* scenario(3600, limited);
      yield* Effect.gen(function* () {
        const engine = yield* RunEngine;
        const reader = yield* RunReader;
        const reset = yield* resetBlockedCiFix(setup, limited);

        assert.deepStrictEqual((yield* pollAfterCi(limited)).failures, []);
        const fixId = yield* reader.runForEvent(DedupKey.make(reset.blocked.eventId));
        assert(Option.isSome(fixId));
        const waiting = yield* engine.inspect(fixId.value).pipe(
          Effect.repeat({
            until: ({ run }) => run.state._tag === "Waiting" || run.state._tag === "Canceled",
            schedule: Schedule.spaced("10 millis"),
          }),
          Effect.timeout("5 seconds"),
        );
        assert.strictEqual(waiting.run.state._tag, "Waiting");
        assert.deepStrictEqual(waiting.attempts, []);
        yield* engine.approve(
          fixId.value,
          Event.make({
            id: EventId.make("approve-ci-fix"),
            dedupKey: DedupKey.make("approve-ci-fix"),
            receivedAt: yield* DateTime.now,
            payload: {},
          }),
          ApprovalSource.make({ channel: "ui", approver: Option.none() }),
        );
        yield* Ref.get(setup.tasks).pipe(
          Effect.repeat({
            until: (tasks) => tasks.length === 2,
            schedule: Schedule.spaced("10 millis"),
          }),
          Effect.timeout("5 seconds"),
        );

        yield* answerResetAgain(setup, limited, reset, 2);
        const fix = yield* engine.inspect(fixId.value);
        assert.strictEqual(fix.event.id, reset.blocked.eventId);
        assert.include((yield* Ref.get(setup.tasks))[1] ?? "", "TypeError: failing CI log");
      }).pipe(Effect.provide(withPolling(setup)));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("a cycle reset keeps a replayed CI fix queued while its loop is paused", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const limited = yield* blockedFixInstance("none");
      const setup = yield* scenario(3600, limited);
      yield* Effect.gen(function* () {
        const engine = yield* RunEngine;
        const budgets = yield* CycleBudgets;
        const controls = yield* LoopControl;
        const reset = yield* resetBlockedCiFix(setup, limited);
        yield* controls.pause(loop.name);

        assert.deepStrictEqual((yield* pollAfterCi(limited)).failures, []);
        assert.strictEqual((yield* Ref.get(setup.tasks)).length, 1);
        for (const pending of yield* budgets.pendingResets)
          yield* budgets.acknowledgeReset(pending);
        yield* controls.unpause(loop.name);
        yield* engine.admitCiFixes;
        yield* Ref.get(setup.tasks).pipe(
          Effect.repeat({
            until: (tasks) => tasks.length === 2,
            schedule: Schedule.spaced("10 millis"),
          }),
          Effect.timeout("5 seconds"),
        );

        yield* answerResetAgain(setup, limited, reset, 2);
        const fixId = yield* (yield* RunReader).runForEvent(DedupKey.make(reset.blocked.eventId));
        assert(Option.isSome(fixId));
        assert.strictEqual((yield* engine.inspect(fixId.value)).event.id, reset.blocked.eventId);
        assert.include((yield* Ref.get(setup.tasks))[1] ?? "", "TypeError: failing CI log");
      }).pipe(Effect.provide(withPolling(setup)));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live.each([
  { recorded: "none", current: "required", expected: "required", snapshotFails: false },
  { recorded: "none", current: "required", expected: "required", snapshotFails: true },
  {
    recorded: "required",
    current: Source.make("item.isDraft"),
    expected: "none",
    snapshotFails: false,
  },
] as const)(
  "a replayed CI fix recorded with approval $recorded takes approval $current from the current loop (first GitHub read fails: $snapshotFails)",
  ({ recorded, current, expected, snapshotFails }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixtureInstance = yield* instance;
        const configured = (approval: LoopFile["approval"]) =>
          LoadedInstance.make({
            ...fixtureInstance,
            loops: [LoopFile.make({ ...loop, maxCycles: CycleLimit.make(1), approval })],
          });
        const setup = yield* scenario(3600, configured(recorded));
        yield* Effect.gen(function* () {
          const engine = yield* RunEngine;
          const budgets = yield* CycleBudgets;
          const reader = yield* RunReader;
          const sourceId = yield* openWait(setup.timeoutSeconds, true);
          yield* Ref.set(
            setup.observed,
            CheckSnapshot.make({ pullRequestState: "open", head, state: "failure" }),
          );
          yield* (yield* CiMonitor).reconcile(configured(recorded), Option.none());
          const source = yield* engine.inspect(sourceId);
          assert.strictEqual(source.run.state._tag, "Failed");
          const ask = (yield* budgets.asks)[0] ?? assert.fail("missing cycle ask");
          const blocked = ask.blocks[0] ?? assert.fail("missing CI block");
          const unlinked = yield* reader.ciFixRuns([sourceId]);
          assert.strictEqual(unlinked.size, 0);
          const edited = configured(current);
          yield* Ref.set(setup.currentInstance, edited);
          yield* Ref.set(setup.snapshotIsDraft, true);

          const replayed = yield* budgets.reset(
            ask.id,
            Event.make({
              id: EventId.make("reset-edited-ci-fix"),
              dedupKey: DedupKey.make("reset-edited-ci-fix"),
              receivedAt: yield* DateTime.now,
              payload: {},
            }),
          );
          if (snapshotFails) {
            yield* Ref.set(
              setup.snapshotFailure,
              Option.some(
                GitHubApiError.make({
                  operation: "fetch-pull-request-snapshot",
                  status: Option.some(503),
                  message: "GitHub is temporarily unavailable",
                }),
              ),
            );
            yield* engine.reconcile;
            // The fix stays queued until a recheck can read the pull request.
            const held = yield* reader.runForEvent(DedupKey.make(blocked.eventId));
            assert(Option.isNone(held));
            yield* Ref.set(setup.snapshotFailure, Option.none());
            yield* engine.reconcile;
          } else {
            const cycle = yield* pollAfterCi(edited);
            assert.deepStrictEqual(cycle.failures, []);
          }

          assert.deepStrictEqual(replayed, [blocked.eventId]);
          const fixId = yield* reader.runForEvent(DedupKey.make(blocked.eventId));
          assert(Option.isSome(fixId));
          const fix = yield* engine.inspect(fixId.value).pipe(
            Effect.repeat({
              until: ({ run }) =>
                run.state._tag === "Waiting" ||
                run.state._tag === "Succeeded" ||
                run.state._tag === "Failed",
              schedule: Schedule.spaced("10 millis"),
            }),
            Effect.timeout("5 seconds"),
          );
          const reason = Option.getOrElse(fix.approvalReason, () => "");
          if (expected === "required") {
            assert.strictEqual(fix.run.state._tag, "Waiting");
            assert.deepStrictEqual(fix.attempts, []);
          } else {
            assert.strictEqual(fix.run.state._tag, "Succeeded");
            assert(Option.isNone(fix.approval));
            const tasks = yield* Ref.get(setup.tasks);
            assert.include(tasks[1] ?? "", "TypeError: failing CI log");
          }
          if (current === "required") assert.include(reason, "the loop requires approval");
          else {
            assert.include(reason, `condition evaluated to ${expected === "required"}`);
            assert.include(reason, current);
          }
          const linked = yield* reader.ciFixRuns([sourceId]);
          assert.strictEqual(linked.get(sourceId)?.runId, fixId.value);
          yield* engine.drain;
        }).pipe(
          Effect.provide(
            testPollingLayer().pipe(
              Layer.provide(gitHubHostOverStore),
              Layer.provide(intakeLayer),
              Layer.provideMerge(Layer.merge(setup.runtime, inertGitHubLabelWriterLayer)),
            ),
          ),
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.live.each(["removed", "changed"] as const)(
  "a replayed CI fix uses current settings and task instructions when CI is %s",
  (change) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixtureInstance = yield* instance;
        const oldPolicy = CiPolicy.make({
          fixLoop: LoopName.make("old-fix"),
          timeoutSeconds: 60,
        });
        const newPolicy = CiPolicy.make({
          fixLoop: LoopName.make("new-fix"),
          timeoutSeconds: 7200,
        });
        const recorded = LoadedInstance.make({
          ...fixtureInstance,
          loops: [
            LoopFile.make({
              ...loop,
              maxCycles: CycleLimit.make(1),
              ci: Option.some(oldPolicy),
              labels: greenLabels(),
            }),
          ],
        });
        const editedAgent = AgentFile.make({
          ...agent,
          name: AgentName.make("replacement"),
          model: ModelId.make("gpt-6-astra"),
          persona: AgentPersona.make("Use the updated agent."),
        });
        const editedLoop = LoopFile.make({
          ...loop,
          agent: editedAgent.name,
          approval: "required",
          maxCycles: CycleLimit.make(4),
          permissions: "read",
          body: PromptTemplate.make(
            "This edited prompt must not replace the recorded failure task.",
          ),
          ci: change === "removed" ? Option.none() : Option.some(newPolicy),
          labels: change === "removed" ? Option.none() : greenLabels(),
        });
        const edited = LoadedInstance.make({
          ...fixtureInstance,
          agents: [editedAgent],
          loops: [editedLoop],
        });
        const setup = yield* scenario(3600, recorded);
        yield* Effect.gen(function* () {
          const engine = yield* RunEngine;
          const reader = yield* RunReader;
          const budgets = yield* CycleBudgets;
          const sourceId = yield* openWait(setup.timeoutSeconds, true);
          yield* Ref.set(
            setup.observed,
            CheckSnapshot.make({ pullRequestState: "open", head, state: "failure" }),
          );
          yield* (yield* CiMonitor).reconcile(recorded, Option.none());
          const ask = (yield* budgets.asks)[0] ?? assert.fail("missing cycle ask");
          const blocked = ask.blocks[0] ?? assert.fail("missing CI block");
          yield* Ref.set(setup.currentInstance, edited);
          yield* budgets.reset(
            ask.id,
            Event.make({
              id: EventId.make("reset-settings"),
              dedupKey: DedupKey.make("reset-settings"),
              receivedAt: yield* DateTime.now,
              payload: {},
            }),
          );
          yield* engine.reconcile;
          const fixId = yield* reader.runForEvent(DedupKey.make(blocked.eventId));
          assert(Option.isSome(fixId));
          const fix = yield* engine.inspect(fixId.value).pipe(
            Effect.repeat({
              until: ({ run }) => run.state._tag === "Waiting",
              schedule: Schedule.spaced("10 millis"),
            }),
            Effect.timeout("5 seconds"),
          );
          assert.deepStrictEqual(fix.agent, editedAgent.agent);
          assert.strictEqual(fix.permissions, "read");
          assert.deepStrictEqual(fix.ciPolicy, editedLoop.ci);
          yield* engine.approve(
            fixId.value,
            Event.make({
              id: EventId.make("approve-current-settings"),
              dedupKey: DedupKey.make("approve-current-settings"),
              receivedAt: yield* DateTime.now,
              payload: {},
            }),
            ApprovalSource.make({ channel: "ui", approver: Option.none() }),
          );
          const executed = yield* Ref.get(setup.executions).pipe(
            Effect.repeat({
              until: (all) => all.some(({ run }) => run.id === fixId.value),
              schedule: Schedule.spaced("10 millis"),
            }),
            Effect.timeout("5 seconds"),
          );
          const execution =
            executed.find(({ run }) => run.id === fixId.value) ??
            assert.fail("missing fix execution");
          assert.deepStrictEqual(execution.agent, editedAgent.agent);
          assert.strictEqual(execution.permissions, "read");
          assert.strictEqual(execution.task, fix.task);
          const database = new DatabaseSync(join(setup.directory, ".usine/runtime.sqlite"));
          const row = yield* Effect.sync(() =>
            database
              .prepare(
                "SELECT ci_instructions, ci_failure_head, cycle_limit FROM usine_trigger_events WHERE event_id = ?",
              )
              .get(blocked.eventId),
          ).pipe(
            Effect.ensuring(Effect.sync(() => database.close())),
            Effect.flatMap(
              Schema.decodeUnknownEffect(
                Schema.Struct({
                  ci_instructions: Schema.NullOr(Schema.String),
                  ci_failure_head: Schema.NullOr(Schema.String),
                  cycle_limit: Schema.NullOr(Schema.Finite),
                }),
              ),
            ),
          );
          const saved = {
            ciInstructions: Option.fromNullishOr(row.ci_instructions),
            ciFailureHead: Option.fromNullishOr(row.ci_failure_head),
          };
          assert.strictEqual(row.cycle_limit, 4);
          assert.include(fix.task, "Fix the failing checks.");
          assert.include(fix.task, "TypeError: failing CI log");
          assert.include(fix.task, `Head: ${head}`);
          assert.notInclude(fix.task, "This edited prompt");
          if (change === "removed") {
            assert.notInclude(fix.task, CI_INSTRUCTIONS);
            assert(Option.isNone(saved.ciInstructions));
          } else {
            assert.deepStrictEqual(saved.ciInstructions, Option.some(CI_INSTRUCTIONS));
            assert(fix.task.endsWith(CI_INSTRUCTIONS + ISSUE_INSTRUCTIONS));
            assert.strictEqual(fix.task.split(CI_INSTRUCTIONS).length, 2);
          }
          assert.deepStrictEqual(saved.ciFailureHead, Option.some(head));
          const links = yield* reader.ciFixRuns([sourceId]);
          assert.strictEqual(links.get(sourceId)?.runId, fixId.value);
          yield* engine.drain;
        }).pipe(Effect.provide(setup.runtime));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "a replayed CI fix recorded with an earlier wording ends with one current CI instruction",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixtureInstance = yield* instance;
        const policy = CiPolicy.make({ fixLoop: loop.name, timeoutSeconds: 3600 });
        const configured = LoadedInstance.make({
          ...fixtureInstance,
          loops: [
            LoopFile.make({
              ...loop,
              maxCycles: CycleLimit.make(1),
              approval: "required",
              ci: Option.some(policy),
              labels: greenLabels(),
            }),
          ],
        });
        const setup = yield* scenario(3600, configured);
        yield* Effect.gen(function* () {
          const engine = yield* RunEngine;
          const reader = yield* RunReader;
          const budgets = yield* CycleBudgets;
          yield* openWait(setup.timeoutSeconds, true);
          yield* Ref.set(
            setup.observed,
            CheckSnapshot.make({ pullRequestState: "open", head, state: "failure" }),
          );
          yield* (yield* CiMonitor).reconcile(configured, Option.none());
          const ask = (yield* budgets.asks)[0] ?? assert.fail("missing cycle ask");
          const blocked = ask.blocks[0] ?? assert.fail("missing CI block");
          const earlier = "\n\nAn earlier wording of the CI handoff.";
          // Stands for an Event recorded by an earlier release with other instructions.
          const withDatabase = <A>(use: (database: DatabaseSync) => A) =>
            Effect.sync(() => {
              const database = new DatabaseSync(join(setup.directory, ".usine/runtime.sqlite"));
              try {
                return use(database);
              } finally {
                database.close();
              }
            });
          const row = yield* withDatabase((database) =>
            database
              .prepare("SELECT task, ci_instructions FROM usine_trigger_events WHERE event_id = ?")
              .get(blocked.eventId),
          ).pipe(
            Effect.flatMap(
              Schema.decodeUnknownEffect(
                Schema.Struct({ task: Schema.String, ci_instructions: Schema.String }),
              ),
            ),
          );
          const current = withGeneratedInstructions("", {
            ci: Option.some(policy),
            labels: greenLabels(),
          }).ciInstructions;
          assert(Option.isSome(current));
          assert.strictEqual(row.ci_instructions, current.value);
          assert(row.task.endsWith(current.value + ISSUE_INSTRUCTIONS));
          const stored = {
            prompt: row.task.slice(0, -row.ci_instructions.length - ISSUE_INSTRUCTIONS.length),
            instructions: row.ci_instructions,
          };
          yield* withDatabase((database) =>
            database
              .prepare(
                "UPDATE usine_trigger_events SET task = ?, ci_instructions = ? WHERE event_id = ?",
              )
              .run(`${stored.prompt}${earlier}`, earlier, blocked.eventId),
          );
          yield* budgets.reset(
            ask.id,
            Event.make({
              id: EventId.make("reset-recorded-instructions"),
              dedupKey: DedupKey.make("reset-recorded-instructions"),
              receivedAt: yield* DateTime.now,
              payload: {},
            }),
          );
          yield* engine.reconcile;
          const fixId = yield* reader.runForEvent(DedupKey.make(blocked.eventId));
          assert(Option.isSome(fixId));
          const fix = yield* engine.inspect(fixId.value).pipe(
            Effect.repeat({
              until: ({ run }) => run.state._tag === "Waiting",
              schedule: Schedule.spaced("10 millis"),
            }),
            Effect.timeout("5 seconds"),
          );
          assert.include(stored.prompt, "TypeError: failing CI log");
          assert.strictEqual(
            fix.task,
            `${stored.prompt}${stored.instructions}${ISSUE_INSTRUCTIONS}`,
          );
          assert.notInclude(fix.task, earlier);
          assert.strictEqual(fix.task.split(CI_INSTRUCTIONS).length, 2);
          yield* engine.drain;
        }).pipe(Effect.provide(setup.runtime));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("revokes a replayed CI fix when its loop's agent leaves the roster", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixtureInstance = yield* instance;
      const recorded = LoadedInstance.make({
        ...fixtureInstance,
        loops: [LoopFile.make({ ...loop, maxCycles: CycleLimit.make(1) })],
      });
      const setup = yield* scenario(3600, recorded);
      yield* Effect.gen(function* () {
        const engine = yield* RunEngine;
        const reader = yield* RunReader;
        const budgets = yield* CycleBudgets;
        yield* openWait(setup.timeoutSeconds, true);
        yield* Ref.set(
          setup.observed,
          CheckSnapshot.make({ pullRequestState: "open", head, state: "failure" }),
        );
        yield* (yield* CiMonitor).reconcile(recorded, Option.none());
        const ask = (yield* budgets.asks)[0] ?? assert.fail("missing cycle ask");
        const blocked = ask.blocks[0] ?? assert.fail("missing CI block");
        yield* Ref.set(
          setup.currentInstance,
          LoadedInstance.make({ ...recorded, agents: [], loops: [] }),
        );
        yield* budgets.reset(
          ask.id,
          Event.make({
            id: EventId.make("reset-missing-agent"),
            dedupKey: DedupKey.make("reset-missing-agent"),
            receivedAt: yield* DateTime.now,
            payload: {},
          }),
        );
        yield* engine.reconcile;
        const revoked = yield* reader.runForEvent(DedupKey.make(blocked.eventId));
        assert(Option.isNone(revoked));
        yield* Ref.set(setup.currentInstance, recorded);
        yield* engine.reconcile;
        const restored = yield* reader.runForEvent(DedupKey.make(blocked.eventId));
        assert(Option.isNone(restored));
        assert.strictEqual((yield* Ref.get(setup.tasks)).length, 1);
        yield* engine.drain;
      }).pipe(Effect.provide(setup.runtime));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("polling revokes an approval-waiting CI fix after green checks", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixtureInstance = yield* instance;
      const limited = LoadedInstance.make({
        ...fixtureInstance,
        loops: [LoopFile.make({ ...loop, maxCycles: CycleLimit.make(1), approval: "required" })],
      });
      const setup = yield* scenario(3600, limited);
      yield* Effect.gen(function* () {
        const engine = yield* RunEngine;
        const budgets = yield* CycleBudgets;
        yield* openWait(setup.timeoutSeconds, true);
        yield* Ref.set(
          setup.observed,
          CheckSnapshot.make({ pullRequestState: "open", head, state: "failure" }),
        );
        yield* (yield* CiMonitor).reconcile(limited, Option.none());
        const ask = (yield* budgets.asks)[0] ?? assert.fail("missing cycle ask");
        const blocked = ask.blocks[0] ?? assert.fail("missing CI block");
        yield* budgets.reset(
          ask.id,
          Event.make({
            id: EventId.make("reset-waiting-ci-fix"),
            dedupKey: DedupKey.make("reset-waiting-ci-fix"),
            receivedAt: yield* DateTime.now,
            payload: {},
          }),
        );
        assert.deepStrictEqual((yield* pollAfterCi(limited)).failures, []);
        const reader = yield* RunReader;
        const fixId = yield* reader.runForEvent(DedupKey.make(blocked.eventId));
        assert(Option.isSome(fixId));
        const waiting = yield* engine.inspect(fixId.value).pipe(
          Effect.repeat({
            until: ({ run }) => run.state._tag === "Waiting",
            schedule: Schedule.spaced("10 millis"),
          }),
          Effect.timeout("5 seconds"),
        );
        assert.deepStrictEqual(waiting.attempts, []);

        yield* Ref.set(
          setup.observed,
          CheckSnapshot.make({ pullRequestState: "open", head, state: "success" }),
        );
        assert.deepStrictEqual((yield* pollAfterCi(limited)).failures, []);
        yield* engine.reconcile;
        const revoked = yield* engine.inspect(fixId.value);
        assert.strictEqual(revoked.run.state._tag, "Canceled");
        assert(revoked.run.state._tag === "Canceled");
        assert.strictEqual(revoked.run.state.reason._tag, "Revoked");
        assert.deepStrictEqual(revoked.attempts, []);
        assert.strictEqual((yield* Ref.get(setup.tasks)).length, 1);
      }).pipe(
        Effect.provide(
          testPollingLayer().pipe(
            Layer.provide(gitHubHostOverStore),
            Layer.provide(intakeLayer),
            Layer.provideMerge(Layer.merge(setup.runtime, inertGitHubLabelWriterLayer)),
          ),
        ),
      );
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live.each([
  { state: "failure", outcome: "admitted" },
  { state: "failure", outcome: "admitted and pushed" },
  { state: "failure", outcome: "timed out" },
  { state: "conflict", outcome: "admitted through unknown mergeability" },
] as const)("a queued CI fix for $state waits for admission until $outcome", ({ state, outcome }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixtureInstance = yield* instance;
      const fixturePayload = yield* payload;
      const completion = yield* Deferred.make<StepResult>();
      const setup = yield* scenario(
        outcome === "timed out" ? 1 : 3600,
        fixtureInstance,
        Deferred.await(completion),
      );
      yield* Effect.gen(function* () {
        const engine = yield* RunEngine;
        const sourceId = yield* openWait(setup.timeoutSeconds);
        const expressions = yield* ExpressionEngine;

        const existing = yield* triggerSubmission(expressions, {
          source: gitHubPluginName,
          subject: Option.none(),
          factoryDepth: FactoryDepth.make(0),
          loop,
          agent: agent.agent,
          dedupKey: DedupKey.make("existing-fix"),
          cycleGeneration: CycleGeneration.make(0),
          itemKey: gitHubItemKey(repository, 815),
          lanes: Option.none(),
          labels: Option.none(),
          stream: { labels: true, subject: "item" },
          approvalNotes: noApprovalNotes,
          payload: fixturePayload,
          receivedAt: yield* DateTime.now,
          repository: fixtureInstance.config.repos[0] ?? assert.fail("missing repo"),
          revision: RepositoryRevision.make(head),
          task: AttemptTask.make("Fix current findings"),
        });
        const active = yield* engine.submit(
          Submission.make({ ...existing, ciFailureHead: Option.some(head) }),
        );
        assert(active._tag === "Claimed");
        yield* Ref.get(setup.tasks).pipe(
          Effect.repeat({
            until: (all) => all.length === 2,
            schedule: Schedule.spaced("10 millis"),
          }),
          Effect.timeout("5 seconds"),
        );
        yield* Ref.set(
          setup.observed,
          CheckSnapshot.make({ pullRequestState: "open", head, state }),
        );
        const monitor = yield* CiMonitor;

        yield* monitor.reconcile(fixtureInstance, Option.none());

        assert.strictEqual((yield* engine.inspect(sourceId)).run.state._tag, "AwaitingCi");
        if (outcome === "timed out") {
          yield* Effect.sleep("1100 millis");

          yield* monitor.reconcile(fixtureInstance, Option.none());

          assert.strictEqual((yield* engine.inspect(sourceId)).run.state._tag, "Failed");
        }
        if (outcome === "admitted through unknown mergeability") {
          yield* Ref.set(setup.mergeable, "UNKNOWN");
        }
        yield* Deferred.succeed(completion, StepResult.make({ message: "Fixed", facts: [] }));
        yield* Ref.get(setup.tasks).pipe(
          Effect.repeat({
            until: (all) => all.length === 3,
            schedule: Schedule.spaced("10 millis"),
          }),
          Effect.timeout("5 seconds"),
        );
        yield* engine.drain;
        yield* Ref.set(setup.mergeable, "CONFLICTING");
        if (outcome === "admitted and pushed") {
          yield* Ref.set(
            setup.observed,
            CheckSnapshot.make({
              pullRequestState: "open",
              head: CommitSha.make("c".repeat(40)),
              state: "success",
            }),
          );
        }

        yield* monitor.reconcile(fixtureInstance, Option.none());
        const source = yield* engine.inspect(sourceId);
        if (outcome !== "timed out") {
          assert(source.run.state._tag === "HandedOff");
          assert.strictEqual(source.run.state.head, head);
          assert.strictEqual(
            source.attempts.at(-1)?.outcome.pipe(
              Option.map(({ _tag }) => _tag),
              Option.getOrNull,
            ),
            "HandedOff",
          );
          assert.notStrictEqual(source.run.state.fixRunId, active.runId);

          assert.strictEqual(
            (yield* engine.inspect(source.run.state.fixRunId)).run.loop,
            loop.name,
          );
        } else {
          assert.strictEqual(source.run.state._tag, "Failed");
        }

        assert.strictEqual((yield* Ref.get(setup.mutations)).length, 0);

        assert.strictEqual((yield* Ref.get(setup.tasks)).length, 3);
      }).pipe(Effect.provide(setup.runtime));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);
