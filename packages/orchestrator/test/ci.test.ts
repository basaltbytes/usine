// @module-tag timing
import { FactorySource } from "../src/factory/source.ts";
import { FactoryDepth } from "@usine/core/factory-event";
import { gitHubPluginName } from "@usine/github/items";
import { gitHubHostOverStore } from "./support/polling.ts";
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
import { LoopFile, PromptTemplate } from "@usine/config/loop";
import { Trigger } from "@usine/config/stream";
import { AgentName, AgentPersona } from "@usine/core/agent";
import { ModelId } from "@usine/core/agent/brain";
import { AttemptTask } from "@usine/core/attempt";
import { declaredWorkers, runSummaryView, runView } from "../src/operator/projection.ts";
import { MissingLabelsFailureView } from "@usine/api/run";
import { runNeedsAttention } from "../src/board/items.ts";
import { CiPolicy, WorkflowRunId, WorkflowRerun } from "@usine/core/ci";
import { CycleGeneration, CycleLimit } from "@usine/core/cycle-budget";
import { DedupKey, Event, EventId } from "@usine/core/event";
import { GitHubLabelName } from "@usine/core/label";
import { LoopGreenLabels, LoopLabelChange, LoopName } from "@usine/core/loop";
import { CommitSha, RepositoryName, RepositoryRevision } from "@usine/core/repository";
import * as RunState from "@usine/core/run/state";
import { ApprovalSource } from "@usine/core/run/approval";
import { PullRequest, StepResult } from "@usine/core/step/result";
import { CycleBudgets } from "@usine/engine/cycle-budget";
import { RunReader, type RunSnapshot, summarizeRun } from "@usine/engine/run-reader";
import { LoopControl } from "@usine/engine/loop-control";
import { EnginePersistenceError, RunEngine, Submission } from "@usine/engine/engine";
import { ExpressionEngine, Source } from "@usine/expression/expression-engine";
import {
  ActionsJobRef,
  CheckSnapshot,
  FailedWorkflowRun,
  HeadWorkflowRunState,
  RunningWorkflowRun,
  UnfinishedCheck,
  WorkflowJob,
} from "@usine/github/checks";
import { GitHubApiError, GitHubRateLimitError } from "@usine/github/github-app";
import { IssuePayload } from "@usine/github/polling";
import { DateTime, Deferred, Effect, Fiber, Layer, Logger, Option, Ref, Schema } from "effect";
import { TestClock } from "effect/testing";
import { attachedSourcesLayer } from "./support/sources.ts";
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
import { TestPolling, testPollingLayer } from "./support/polling.ts";
import { noApprovalNotes } from "../src/approval.ts";
import {
  CI_INSTRUCTIONS,
  ISSUE_INSTRUCTIONS,
  triggerSubmission,
  withGeneratedInstructions,
} from "../src/trigger-submission.ts";
import { GitHubItemNumber, gitHubItemKey } from "@usine/github/item";
import { inertGitHubLabelWriterLayer } from "./support/polling.ts";
import { issueStream, pullRequestStream } from "./support/streams.ts";
import { intakeLayer } from "./support/intake.ts";
import {
  repository,
  head,
  gateRunId,
  gateJob,
  gateJobs,
  jobRef,
  canceledJobs,
  job,
  failedCheck,
  agent,
  loop,
  instance,
  payload,
  developmentGreen,
  greenLabels,
  scenario,
  waitForProgress,
  waitForFixTask,
  passCiDeadline,
  openWaitOf,
  openWait,
  type CiScenario,
} from "./support/reconcile.ts";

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
        const settled = yield* waitForProgress(
          engine.inspect(runId),
          ({ run }) => run.state._tag !== "AwaitingCi",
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
        // Native async handles can keep the last response alive across several check phases.
        const retained = yield* Effect.promise(() => setImmediate()).pipe(
          Effect.map(() => queryObjects(ResponseBody, { format: "count" })),
          Effect.repeat({ until: (count) => count === 0, times: 4 }),
        );
        assert.strictEqual(retained, 0);

        assert.strictEqual((yield* engine.inspect(runId)).run.state._tag, "AwaitingCi");

        assert.strictEqual((yield* Ref.get(setup.tasks)).length, 1);

        assert.strictEqual((yield* Ref.get(setup.mutations)).length, 0);
        if (hour < 6) yield* TestClock.adjust("1 hour");
      }
    }).pipe(Effect.provide(setup.runtime));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("green CI observed after the deadline applies the recorded labels once", () =>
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
        yield* passCiDeadline(setup);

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
  id: WorkflowRunId.make(42672750451),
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
  id: WorkflowRunId.make(42672750451),
  workflow: "CI",
  status: "in_progress",
  url: `https://github.com/${repository}/actions/runs/42672750451`,
});

it.effect("a workflow run that has not concluded keeps green CI waiting until the deadline", () =>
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

        yield* passCiDeadline(setup);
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
  id: WorkflowRunId.make(43097310882),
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

it.effect("a workflow run still queued at the deadline names the run and how to rerun it", () =>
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

        yield* passCiDeadline(setup);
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

const gateRun = (
  state: "concluded" | "running",
  {
    jobs = gateJobs,
    conclusion = "failure",
    others = [],
  }: {
    readonly jobs?: ReadonlyArray<WorkflowJob>;
    readonly conclusion?: FailedWorkflowRun["conclusion"];
    readonly others?: ReadonlyArray<RunningWorkflowRun>;
  } = {},
) => {
  const fields = {
    id: gateRunId,
    workflow: "CI",
    url: `https://github.com/${repository}/actions/runs/${gateRunId}`,
    jobs,
  };
  return state === "concluded"
    ? HeadWorkflowRunState.make({
        failed: [FailedWorkflowRun.make({ ...fields, conclusion })],
        running: others,
      })
    : HeadWorkflowRunState.make({
        failed: [],
        running: [RunningWorkflowRun.make({ ...fields, status: "in_progress" }), ...others],
      });
};

it.effect("a failed gate job with queued siblings is incomplete CI and starts no fix", () =>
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
            actionsJob: Option.some(jobRef(gateRunId, 9002)),
          }),
          UnfinishedCheck.make({
            name: "test (rest)",
            actionsJob: Option.some(jobRef(gateRunId, 9003)),
          }),
        ]);
        yield* monitor.reconcile(fixtureInstance, Option.none());

        const incomplete = yield* engine.inspect(runId);
        assert(incomplete.run.state._tag === "Failed");
        assert.isTrue(Option.isSome(incomplete.run.state.unfinishedCi));
        const { failure } = failedAttempt(incomplete);
        assert(failure._tag === "InfraFailure");
        assert.isUndefined(failure.ciCanceled);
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

it.effect("a failed gate job whose siblings stay queued past the deadline is incomplete CI", () =>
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
        yield* passCiDeadline(setup);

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

it.effect("a gate failure from an earlier attempt of a rerun run keeps the wait pending", () =>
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

        yield* passCiDeadline(setup);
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

// Worker image run 43099999999 concluded with a publish job that failed because the build that it
// needs stayed queued, so its failed check is exempt and the rollup is red while CI run 43098104121 goes on.
const workerImageRunId = WorkflowRunId.make(43099999999);
const workerImageRun = (status: string, jobs: ReadonlyArray<WorkflowJob> = []) =>
  RunningWorkflowRun.make({
    id: workerImageRunId,
    workflow: "Worker image",
    status,
    url: `https://github.com/${repository}/actions/runs/${workerImageRunId}`,
    jobs,
  });
const workerImageJob = jobRef(workerImageRunId, 8001);
const partialWorkerImageRun = FailedWorkflowRun.make({
  id: workerImageRunId,
  workflow: "Worker image",
  conclusion: "failure",
  url: `https://github.com/${repository}/actions/runs/${workerImageRunId}`,
  jobs: [
    job(workerImageJob.jobId, "publish", "completed", "failure", [8002]),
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
          const gateFailure = gateRunWithJobs(gateJobs);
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
            Ref.set(setup.workflowRuns, Effect.succeed(gateFailure)),
          );
          yield* Ref.set(setup.failedChecks, [
            failedCheck("publish", workerImageJob),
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
        yield* Ref.set(setup.failedChecks, [failedCheck("ci", jobRef(queuedRun.id, 7001))]);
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

it.effect("at the deadline, CI that ran only in part also names every run that didn't finish", () =>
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
        yield* passCiDeadline(setup);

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
              gateRun("concluded", {
                others: [
                  workerImageRun("in_progress", [
                    job(workerImageJob.jobId, "build (amd64)", "in_progress"),
                    job(8002, "build (arm64)", "in_progress"),
                  ]),
                ],
              }),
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
              gateRun("concluded", {
                others: [
                  workerImageRun("in_progress", [
                    job(workerImageJob.jobId, "build (amd64)", "completed", "failure"),
                    job(8002, "build (arm64)", "in_progress"),
                  ]),
                ],
              }),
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
              actionsJob: Option.some(jobRef(gateRunId, 9002)),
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
              gateRun("concluded", {
                others: [
                  workerImageRun("in_progress", [
                    job(workerImageJob.jobId, "build (amd64)", "completed", "failure"),
                    job(8002, "build (arm64)", "in_progress"),
                  ]),
                ],
              }),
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

// Sets the workflow runs that GitHub reports with a red rollup. The failed check runs include the
// canceled jobs, as on GitHub.
const observeRuns = (setup: CiScenario, runs: HeadWorkflowRunState) =>
  Effect.all([
    Ref.set(setup.workflowRuns, Effect.succeed(runs)),
    Ref.set(
      setup.failedChecks,
      [...runs.failed, ...runs.running].flatMap(({ id: runId, jobs }) =>
        jobs
          .filter(({ failed, canceled }) => failed || canceled)
          .map(({ id, name }) => failedCheck(name, ActionsJobRef.make({ runId, jobId: id }))),
      ),
    ),
    Ref.set(
      setup.observed,
      CheckSnapshot.make({ pullRequestState: "open", head, state: "failure" }),
    ),
  ]);
const canceledRun = gateRun("concluded", { jobs: canceledJobs, conclusion: "cancelled" });

it.live(
  "CI that passes in a rerun of a canceled attempt applies the labels and spends no cycle",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixtureInstance = yield* instance;
        // The wait's own run spends the only cycle, so a fix would open a cycle-budget need.
        const limited = LoadedInstance.make({
          ...fixtureInstance,
          loops: [LoopFile.make({ ...loop, maxCycles: CycleLimit.make(1) })],
        });
        const setup = yield* scenario(3600, limited, undefined, "prose", {
          [loop.name]: developmentGreen,
        });
        yield* Effect.gen(function* () {
          const engine = yield* RunEngine;
          const monitor = yield* CiMonitor;
          const runId = yield* openWait(setup.timeoutSeconds, true);
          const reconcilesTo = Effect.fn("test.reconcilesTo")(function* (state: string) {
            yield* monitor.reconcile(limited, Option.none());
            const { run } = yield* engine.inspect(runId);
            assert.strictEqual(run.state._tag, state);
          });

          // The jobs are canceled before the gate job exists and before the run concludes.
          yield* observeRuns(
            setup,
            gateRun("running", { jobs: canceledJobs.filter(({ name }) => name !== "ci") }),
          );
          yield* reconcilesTo("AwaitingCi");
          yield* observeRuns(setup, gateRun("running", { jobs: canceledJobs }));
          yield* reconcilesTo("AwaitingCi");
          // Attempt 1 concluded, and GitHub hasn't created attempt 2.
          yield* observeRuns(setup, canceledRun);
          yield* reconcilesTo("AwaitingCi");
          assert.strictEqual((yield* Ref.get(setup.mutations)).length, 0);

          yield* Ref.set(
            setup.workflowRuns,
            Effect.succeed(HeadWorkflowRunState.make({ failed: [], running: [] })),
          );
          yield* Ref.set(
            setup.observed,
            CheckSnapshot.make({ pullRequestState: "open", head, state: "success" }),
          );
          yield* reconcilesTo("Succeeded");
          yield* reconcilesTo("Succeeded");

          assert.deepStrictEqual(
            (yield* Ref.get(setup.mutations)).map(({ item, mutation }) => ({
              item,
              add: mutation.add,
              remove: mutation.remove,
            })),
            [{ item: 815, add: ["implemented"], remove: ["agent-in-progress"] }],
          );
          assert.strictEqual((yield* Ref.get(setup.tasks)).length, 1);
          assert.strictEqual((yield* (yield* CycleBudgets).asks).length, 0);
        }).pipe(Effect.provide(setup.runtime));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a canceled run without a rerun by the deadline is incomplete CI", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixtureInstance = yield* instance;
      const setup = yield* scenario(1);
      yield* Effect.gen(function* () {
        const engine = yield* RunEngine;
        const runId = yield* openWait(setup.timeoutSeconds);
        yield* observeRuns(setup, canceledRun);
        yield* passCiDeadline(setup);

        yield* (yield* CiMonitor).reconcile(fixtureInstance, Option.none());

        const incomplete = yield* engine.inspect(runId);
        assert.strictEqual(incomplete.run.state._tag, "Failed");
        const { failure } = failedAttempt(incomplete);
        assert(failure._tag === "InfraFailure");
        assert.isTrue(failure.ciCanceled);
        assert.include(failure.message, `GitHub Actions didn't run CI on head ${head} in full`);
        assert.include(
          failure.message,
          `CI (run ${gateRunId}, cancelled; job ci failed while test (engine), test (server) didn't finish)`,
        );
        assert.strictEqual(
          runView(incomplete, new Set(), declaredWorkers([])).can.applyCiLabels.allowed,
          true,
        );
        assert.strictEqual((yield* Ref.get(setup.mutations)).length, 0);
        assert.strictEqual((yield* Ref.get(setup.tasks)).length, 1);
      }).pipe(Effect.provide(setup.runtime));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each([
  {
    case: "a run that failed with a canceled job and no gate",
    runs: gateRun("concluded", { jobs: [job(9002, "test (engine)", "completed", "cancelled")] }),
    outcome: "AwaitingCi",
  },
  {
    case: "a run canceled before GitHub created its jobs",
    runs: gateRun("concluded", { jobs: [], conclusion: "cancelled" }),
    outcome: "AwaitingCi",
  },
  {
    case: "a gate job that needs a job skipped because of a canceled one",
    runs: gateRun("concluded", {
      jobs: [
        job(9002, "build", "completed", "cancelled"),
        job(9003, "test", "completed", "skipped", [9002]),
        job(gateJob.jobId, "ci", "completed", "failure", [9003]),
      ],
    }),
    outcome: "AwaitingCi",
  },
  {
    case: "a canceled run beside a run that GitHub never created jobs for",
    runs: HeadWorkflowRunState.make({ failed: [...canceledRun.failed, partialRun], running: [] }),
    outcome: "Failed",
  },
] as const)("before the deadline, $case leaves the wait $outcome", ({ runs, outcome }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixtureInstance = yield* instance;
      const setup = yield* scenario(3600);
      yield* Effect.gen(function* () {
        const runId = yield* openWait(setup.timeoutSeconds);
        yield* observeRuns(setup, runs);

        yield* (yield* CiMonitor).reconcile(fixtureInstance, Option.none());

        const settled = yield* (yield* RunEngine).inspect(runId);
        assert.strictEqual(settled.run.state._tag, outcome);
        if (outcome === "Failed") {
          // Statistics count the run as failed, because GitHub canceled only one of its workflows.
          const { failure } = failedAttempt(settled);
          assert(failure._tag === "InfraFailure");
          assert.isUndefined(failure.ciCanceled);
        }
        assert.strictEqual((yield* Ref.get(setup.tasks)).length, 1);
      }).pipe(Effect.provide(setup.runtime));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

const canceledWorkerImageRun = FailedWorkflowRun.make({
  id: workerImageRunId,
  workflow: "Worker image",
  conclusion: "cancelled",
  url: `https://github.com/${repository}/actions/runs/${workerImageRunId}`,
  jobs: [job(8001, "build (amd64)", "completed", "cancelled")],
});
// A failed test beside a queued job that it doesn't need.
const failedRun = gateRun("concluded", {
  jobs: [job(9006, "test (web)", "completed", "failure"), job(9002, "linux", "queued")],
});
const failedAndCanceledRuns = HeadWorkflowRunState.make({
  failed: [...failedRun.failed, canceledWorkerImageRun],
  running: [],
});
const observeStaleGreen = (
  setup: CiScenario,
  pullRequestState: "open" | "merged",
  runs: HeadWorkflowRunState,
) =>
  Effect.andThen(
    observeRuns(setup, runs),
    Ref.set(setup.observed, CheckSnapshot.make({ pullRequestState, head, state: "success" })),
  );

it.live("a green rollup beside a failed run applies no labels, and red CI then starts a fix", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixtureInstance = yield* instance;
      const setup = yield* scenario(3600);
      yield* Effect.gen(function* () {
        const engine = yield* RunEngine;
        const monitor = yield* CiMonitor;
        const runId = yield* openWait(setup.timeoutSeconds);
        yield* observeStaleGreen(setup, "open", failedRun);
        yield* monitor.reconcile(fixtureInstance, Option.none());
        assert.strictEqual((yield* engine.inspect(runId)).run.state._tag, "AwaitingCi");
        assert.strictEqual((yield* Ref.get(setup.mutations)).length, 0);

        yield* observeRuns(setup, failedRun);
        yield* monitor.reconcile(fixtureInstance, Option.none());
        assert.strictEqual((yield* engine.inspect(runId)).run.state._tag, "HandedOff");
        yield* waitForFixTask(setup);
        assert.strictEqual((yield* Ref.get(setup.mutations)).length, 0);
      }).pipe(Effect.provide(setup.runtime));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

// The operator can rerun only the workflow runs that the failure names.
it.effect.each([
  { case: "a failed run", runs: failedRun, ids: [gateRunId] },
  {
    case: "a failed run and a canceled run",
    runs: failedAndCanceledRuns,
    ids: [workerImageRunId, gateRunId],
  },
])("a green rollup beside $case needs the operator at the deadline", ({ runs, ids }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixtureInstance = yield* instance;
      const setup = yield* scenario(1);
      yield* Effect.gen(function* () {
        const engine = yield* RunEngine;
        const monitor = yield* CiMonitor;
        const runId = yield* openWait(setup.timeoutSeconds);
        yield* observeStaleGreen(setup, "open", runs);
        yield* passCiDeadline(setup);
        yield* monitor.reconcile(fixtureInstance, Option.none());

        const incomplete = yield* engine.inspect(runId);
        assert(incomplete.run.state._tag === "Failed");
        assert.deepStrictEqual(incomplete.run.state.incompleteWorkflowRunIds, ids);
        const { attemptId, failure } = failedAttempt(incomplete);
        assert(failure._tag === "InfraFailure");
        assert.isUndefined(failure.ciCanceled);
        assert.include(failure.message, `CI (run ${gateRunId}; test (web) failed)`);

        // The operator's action reads the same stale rollup.
        const refused = yield* Effect.flip(
          monitor.applyLabelsAfterGreen(runId, attemptId, Option.none()),
        );
        assert(refused._tag === "CiNotPassedError");
        assert.include(refused.message, `(run ${ids[0]}`);
        assert.strictEqual((yield* Ref.get(setup.mutations)).length, 0);
        assert.strictEqual((yield* Ref.get(setup.tasks)).length, 1);
      }).pipe(Effect.provide(setup.runtime));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

// An instance whose only project includes the repository `name`, as a rerun watch requires.
const projectInstance = Effect.fn("test.projectInstance")(function* (name: RepositoryName) {
  const config = yield* Schema.decodeEffect(UsineConfig)({
    version: 2,
    repos: [{ name }],
    projects: [{ id: "demo", name: "Demo", repositories: [name] }],
  });
  return LoadedInstance.make({ ...(yield* instance), config, loops: [] });
});

// A run still going, whose queued job the Windows job doesn't need.
const windowsRun = (...others: ReadonlyArray<WorkflowJob>) =>
  gateRun("running", { jobs: [...others, job(9002, "linux", "queued")] });
const canceledWindows = job(9006, "windows", "completed", "cancelled");
const failedWindows = job(9006, "windows", "completed", "failure");

// The rerun watch matches the workflow run IDs that the failure names.
const deadlineRuns = [
  {
    case: "a failed run beside a run still going",
    rollups: ["success", "pending"],
    runs: HeadWorkflowRunState.make({ failed: failedRun.failed, running: [queuedRun] }),
    ids: [queuedRun.id, gateRunId],
    detail: `CI (run ${gateRunId}; test (web) failed)`,
  },
  {
    case: "a failed run",
    rollups: ["pending"],
    runs: failedRun,
    detail: `CI (run ${gateRunId}; test (web) failed)`,
  },
  {
    case: "a run still going with a canceled job",
    rollups: ["failure", "pending"],
    runs: windowsRun(canceledWindows),
    detail: `CI (run ${gateRunId}, in_progress; windows didn't finish)`,
    ciCanceled: true,
  },
  {
    case: "a run still going with a failed job",
    rollups: ["success", "pending"],
    runs: windowsRun(failedWindows),
    detail: `CI (run ${gateRunId}; windows failed)`,
  },
  {
    case: "a run still going with a failed and a canceled job",
    rollups: ["pending"],
    runs: windowsRun(failedWindows, job(9007, "macos", "completed", "cancelled")),
    detail: `CI (run ${gateRunId}; windows failed)`,
  },
] as const;
it.effect.each(
  deadlineRuns.flatMap(({ rollups, ...fields }) =>
    rollups.map((state) => ({ ids: [gateRunId], ciCanceled: undefined, ...fields, state })),
  ),
)(
  "with a $state rollup at the deadline, a rerun of $case applies the labels once it passes",
  ({ state, runs, ids, detail, ciCanceled }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixtureInstance = yield* projectInstance(repository);
        const setup = yield* scenario(1);
        yield* Effect.gen(function* () {
          const engine = yield* RunEngine;
          const monitor = yield* CiMonitor;
          const runId = yield* openWait(setup.timeoutSeconds);
          yield* observeRuns(setup, runs);
          yield* Ref.set(
            setup.observed,
            CheckSnapshot.make({ pullRequestState: "open", head, state }),
          );
          yield* passCiDeadline(setup);
          yield* monitor.reconcile(fixtureInstance, Option.none());

          const incomplete = yield* engine.inspect(runId);
          assert(incomplete.run.state._tag === "Failed");
          assert.deepStrictEqual(incomplete.run.state.incompleteWorkflowRunIds, ids);
          const { attemptId, failure } = failedAttempt(incomplete);
          assert(failure._tag === "InfraFailure");
          assert.strictEqual(failure.ciCanceled, ciCanceled);
          assert.include(failure.message, detail);
          assert.strictEqual((yield* Ref.get(setup.mutations)).length, 0);

          yield* monitor.rerunWorkflow(
            WorkflowRerun.make({ repository, workflowRunId: gateRunId, failedOnly: false }),
          );
          yield* observeStaleGreen(
            setup,
            "open",
            HeadWorkflowRunState.make({ failed: [], running: [] }),
          );
          yield* monitor.reconcile(fixtureInstance, Option.none());
          const resolved = yield* engine.inspect(runId);
          assert.isTrue(Option.contains(resolved.resolvedFailureAttemptId, attemptId));
          assert.strictEqual((yield* Ref.get(setup.mutations)).length, 1);
          assert.strictEqual((yield* Ref.get(setup.tasks)).length, 1);
        }).pipe(Effect.provide(setup.runtime));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.live.each([
  { case: "a failed run", runs: failedRun },
  { case: "a canceled run", runs: canceledRun },
])("a merged pull request with a green rollup beside $case ends without labels", ({ runs }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixtureInstance = yield* instance;
      const setup = yield* scenario(3600);
      yield* Effect.gen(function* () {
        const runId = yield* openWait(setup.timeoutSeconds);
        yield* observeStaleGreen(setup, "merged", runs);
        yield* (yield* CiMonitor).reconcile(fixtureInstance, Option.none());
        assert.strictEqual((yield* (yield* RunEngine).inspect(runId)).run.state._tag, "Succeeded");
        assert.strictEqual((yield* Ref.get(setup.mutations)).length, 0);
        assert.strictEqual((yield* Ref.get(setup.tasks)).length, 1);
      }).pipe(Effect.provide(setup.runtime));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

const testFailure = job(9006, "test (web)", "completed", "failure");
// The build ran although it needs the canceled job, so it can't explain a failure after it.
const dependentFailure = [
  job(9002, "windows", "completed", "cancelled"),
  job(9003, "build", "completed", "success", [9002]),
  job(9006, "test (web)", "completed", "failure", [9003]),
];
// `if: always()` runs the tests whatever `windows` concludes, and they fail on their own.
const failedTestAfter = (windows: "cancelled" | "success") => [
  job(9002, "windows", "completed", windows),
  job(9006, "test (web)", "completed", "failure", [9002]),
];
const failureBesideQueuedJob = [
  testFailure,
  job(9002, "windows", "completed", "cancelled"),
  job(9003, "linux", "queued"),
];

it.live.each<{
  readonly case: string;
  readonly canceled?: ReadonlyArray<WorkflowJob>;
  readonly state: "concluded" | "running";
  readonly jobs: ReadonlyArray<WorkflowJob>;
}>([
  {
    case: "a failed job beside canceled jobs and their gate",
    state: "concluded",
    jobs: [testFailure, ...canceledJobs],
  },
  {
    case: "a failed matrix job that canceled its siblings, without a gate",
    state: "concluded",
    jobs: [testFailure, ...canceledJobs.filter(({ name }) => name !== "ci")],
  },
  {
    case: "a failed job that needs only a job that passed, in a run still going,",
    state: "running",
    jobs: dependentFailure,
  },
  {
    case: "a failed job that needs only a job that passed",
    state: "concluded",
    jobs: dependentFailure,
  },
  {
    case: "the same failed test without the cancellation",
    canceled: failedTestAfter("cancelled"),
    state: "concluded",
    jobs: failedTestAfter("success"),
  },
  {
    case: "a failed job beside a canceled and a queued job, in a run still going,",
    state: "running",
    jobs: failureBesideQueuedJob,
  },
  {
    case: "a failed job beside a canceled and a queued job",
    state: "concluded",
    jobs: failureBesideQueuedJob,
  },
])("after a canceled attempt, $case starts the fix loop", ({ canceled, state, jobs }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixtureInstance = yield* instance;
      const setup = yield* scenario(3600);
      yield* Effect.gen(function* () {
        const engine = yield* RunEngine;
        const monitor = yield* CiMonitor;
        const runId = yield* openWait(setup.timeoutSeconds);
        yield* observeRuns(setup, gateRun("concluded", { jobs: canceled ?? canceledJobs }));
        yield* monitor.reconcile(fixtureInstance, Option.none());
        assert.strictEqual((yield* engine.inspect(runId)).run.state._tag, "AwaitingCi");

        yield* observeRuns(setup, gateRun(state, { jobs }));
        yield* monitor.reconcile(fixtureInstance, Option.none());

        assert.strictEqual((yield* engine.inspect(runId)).run.state._tag, "HandedOff");
        yield* waitForFixTask(setup);
        assert.include((yield* Ref.get(setup.tasks))[1] ?? "", "test (web)");
      }).pipe(Effect.provide(setup.runtime));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live.each([
  {
    case: "two failed jobs beside a queued job",
    state: "concluded",
    jobs: [
      job(gateJob.jobId, "ci", "completed", "failure", [9002, 9004]),
      job(9002, "static", "queued"),
      job(9004, "test (web)", "completed", "failure"),
    ],
    outcome: "HandedOff",
  },
  {
    case: "a failed job beside a timed-out job and a queued job",
    state: "concluded",
    jobs: [
      job(gateJob.jobId, "ci", "completed", "failure", [9002, 9003]),
      job(9002, "static", "queued"),
      job(9003, "test (rest)", "completed", "timed_out"),
    ],
    outcome: "HandedOff",
  },
  {
    case: "one failed job that needs a job left in progress",
    state: "concluded",
    jobs: [
      job(gateJob.jobId, "ci", "completed", "failure", [9002]),
      job(9002, "static", "in_progress"),
    ],
    outcome: "Failed",
  },
  {
    case: "one failed job beside a job in progress",
    state: "running",
    jobs: [job(gateJob.jobId, "ci", "completed", "failure"), job(9002, "static", "in_progress")],
    outcome: "HandedOff",
  },
  {
    case: "one failed job that needs a waiting job",
    state: "running",
    jobs: [
      job(gateJob.jobId, "ci", "completed", "failure", [9002]),
      job(9002, "static", "waiting"),
    ],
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
          yield* Ref.set(setup.workflowRuns, Effect.succeed(gateRun(state, { jobs })));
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

it.effect("only eligible reruns submit and watch matching waits until expiry or green CI", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixtureInstance = yield* projectInstance(repository);
      const other = RepositoryName.make("other/project");
      const otherInstance = yield* projectInstance(other);
      const setup = yield* scenario(60);
      yield* Effect.gen(function* () {
        const engine = yield* RunEngine;
        const monitor = yield* CiMonitor;
        const runId = yield* TestClock.withLive(openWait(setup.timeoutSeconds));
        const now = yield* TestClock.withLive(DateTime.now);
        yield* now.pipe(DateTime.toEpochMillis, TestClock.setTime);
        const poll = monitor.reconcile(fixtureInstance, Option.none());
        yield* Ref.set(
          setup.observed,
          CheckSnapshot.make({ pullRequestState: "open", head, state: "success" }),
        );
        yield* Ref.set(
          setup.workflowRuns,
          Effect.succeed(HeadWorkflowRunState.make({ failed: [partialRun], running: [] })),
        );
        yield* poll;
        const incomplete = yield* engine.inspect(runId);
        const { attemptId } = failedAttempt(incomplete);
        const request = WorkflowRerun.make({
          repository,
          workflowRunId: partialRun.id,
          failedOnly: false,
        });
        const items = yield* monitor.workflowItems(request);
        assert.deepStrictEqual(items, [{ item: gitHubItemKey(repository, 815), head }]);
        const eligible = yield* Ref.get(setup.rerunFacts);
        for (const { scope, attempt, reason } of [
          { scope: "pull_request", attempt: 3, reason: "limit" },
          { scope: "other", attempt: 1, reason: "out_of_scope" },
        ] as const) {
          yield* Ref.set(setup.rerunFacts, { scope, attempt });
          const refusal = yield* Effect.flip(monitor.rerunWorkflow(request));
          assert(refusal._tag === "WorkflowRerunRefusedError");
          assert.strictEqual(refusal.reason, reason);
          assert.strictEqual((yield* Ref.get(setup.submittedReruns)).length, 0);
          assert.strictEqual((yield* engine.awaitingCi).length, 0);
        }
        yield* Ref.set(setup.rerunFacts, { ...eligible, attempt: 2 });
        yield* monitor.rerunWorkflow(
          WorkflowRerun.make({ ...request, workflowRunId: WorkflowRunId.make(1) }),
        );
        yield* monitor.rerunWorkflow(WorkflowRerun.make({ ...request, repository: other }));
        yield* engine.watchCiRerun(request, CommitSha.make("b".repeat(40)));
        assert.strictEqual((yield* engine.awaitingCi).length, 0);
        yield* monitor.rerunWorkflow(request);
        assert.deepStrictEqual((yield* Ref.get(setup.submittedReruns)).at(-1), request);
        assert.strictEqual((yield* engine.awaitingCi)[0]?._tag, "RerunWatch");
        yield* poll;
        assert.strictEqual((yield* Ref.get(setup.mutations)).length, 0);
        yield* Ref.set(
          setup.workflowRuns,
          Effect.succeed(
            HeadWorkflowRunState.make({
              failed: [
                FailedWorkflowRun.make({
                  ...partialRun,
                  jobs: [job(9001, "ci", "completed", "failure")],
                }),
              ],
              running: [],
            }),
          ),
        );
        yield* poll;
        assert.strictEqual((yield* Ref.get(setup.mutations)).length, 0);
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
        assert.strictEqual((yield* poll).failures[0]?.errorTag, "GitHubApiError");
        assert.strictEqual((yield* Ref.get(setup.mutations)).length, 0);
        yield* Ref.set(
          setup.workflowRuns,
          Effect.succeed(HeadWorkflowRunState.make({ failed: [], running: [] })),
        );
        yield* monitor.reconcile(otherInstance, Option.none());
        assert.strictEqual((yield* Ref.get(setup.mutations)).length, 0);
        yield* TestClock.adjust("60 seconds");
        assert.strictEqual((yield* engine.expireCiRerunWatches).length, 0);
        assert.strictEqual((yield* engine.awaitingCi)[0]?._tag, "RerunWatch");
        yield* TestClock.adjust("1 milli");
        assert.strictEqual((yield* engine.awaitingCi).length, 0);
        const expiries: Array<string> = [];
        const logger = Logger.make<unknown, void>(({ logLevel, message }) => {
          const line = jsonKey(message);
          if (logLevel === "Info" && line.includes("CI rerun watch expired")) expiries.push(line);
        });
        yield* poll.pipe(Effect.provide(Logger.layer([logger])));
        assert.strictEqual(expiries.length, 1);
        assert.include(expiries[0] ?? "", runId);
        assert.strictEqual((yield* engine.expireCiRerunWatches).length, 0);
        assert.strictEqual((yield* Ref.get(setup.mutations)).length, 0);
        const expired = yield* engine.inspect(runId);
        assert.isTrue(Option.isNone(expired.resolvedFailureAttemptId));
        assert.isTrue(runView(expired, new Set(), declaredWorkers([])).can.applyCiLabels.allowed);
        yield* monitor.rerunWorkflow(request);
        yield* poll;
        yield* poll;
        const resolved = yield* engine.inspect(runId);
        assert.isTrue(Option.contains(resolved.resolvedFailureAttemptId, attemptId));
        assert.strictEqual((yield* Ref.get(setup.mutations)).length, 1);
        yield* engine.watchCiRerun(request, head);
        assert.strictEqual((yield* engine.awaitingCi).length, 0);
      }).pipe(Effect.provide(setup.runtime));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a later green run on the same head applies labels and resolves the run", () =>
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
        yield* passCiDeadline(setup);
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
it.effect("Apply CI labels on a wait without the loop's labels resolves it with a warning", () =>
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
        yield* passCiDeadline(setup);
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

it.effect("unreadable workflow runs leave Apply CI labels to the check rollup", () =>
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
        yield* passCiDeadline(setup);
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

it.effect("a new head after an unfinished CI wait leaves its labels unapplied", () =>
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
        yield* passCiDeadline(setup);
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

it.effect("green CI on a closed pull request after an unfinished CI wait applies no labels", () =>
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
        yield* passCiDeadline(setup);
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

it.effect("an earlier failed attempt doesn't apply the labels of a later unfinished CI wait", () =>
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
        yield* passCiDeadline(setup);
        yield* monitor.reconcile(fixtureInstance, Option.none());
        const earlier = yield* engine.inspect(runId).pipe(Effect.map(failedAttempt));

        yield* engine.retry(runId);
        yield* waitForProgress(engine.inspect(runId), ({ run }) => run.state._tag === "AwaitingCi");
        yield* passCiDeadline(setup);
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

        const first = yield* monitor.reconcile(fixtureInstance, Option.none());
        assert.deepStrictEqual(first.failures, []);
        const source = yield* engine.inspect(sourceId);
        assert(source.run.state._tag === "HandedOff");
        assert.include(source.run.state.reason, "conflicts with its base branch");
        const fix = yield* engine.inspect(source.run.state.fixRunId);
        assert.strictEqual(fix.run.loop, loop.name);
        assert.include(fix.task, "CONFLICTING and no checks exist");
        assert.include(fix.task, "Merge the base branch");
        assert.include(fix.task, head);

        const repeated = yield* monitor.reconcile(fixtureInstance, Option.none());
        assert.deepStrictEqual(repeated.failures, []);
        yield* waitForFixTask(setup);
        yield* engine.drain;

        const runs = yield* (yield* RunReader).forItems([gitHubItemKey(repository, 815)]);
        const executions = yield* Ref.get(setup.executions);
        const expected = [sourceId, source.run.state.fixRunId];
        assert.sameMembers(
          runs.map(({ run }) => run.id),
          expected,
        );
        assert.deepStrictEqual(
          executions.map(({ run }) => run.id),
          expected,
        );
        assert.strictEqual((yield* Ref.get(setup.mutations)).length, 0);
        assert.strictEqual(
          runNeedsAttention(runView(source, new Set(), declaredWorkers([])), false),
          false,
        );
      }).pipe(Effect.provide(setup.runtime));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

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
            const fix = yield* waitForProgress(
              engine.inspect(sourceId),
              ({ run }) => run.state._tag === "AwaitingCi",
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
        const waiting = yield* waitForProgress(
          engine.inspect(fixId),
          ({ run }) => run.state._tag === "AwaitingCi",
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

it.effect("a pending check timeout records infrastructure failure with job diagnostics", () =>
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
        yield* passCiDeadline(setup);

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
        yield* waitForFixTask(setup);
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
          yield* waitForProgress(
            engine.inspect(fixId.value),
            ({ run }) => run.state._tag === "Waiting",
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
        const waiting = yield* waitForProgress(
          engine.inspect(fixId.value),
          ({ run }) => run.state._tag === "Waiting" || run.state._tag === "Canceled",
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
        yield* waitForFixTask(setup);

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
        yield* waitForFixTask(setup);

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
          const fix = yield* waitForProgress(
            engine.inspect(fixId.value),
            ({ run }) =>
              run.state._tag === "Waiting" ||
              run.state._tag === "Succeeded" ||
              run.state._tag === "Failed",
          );
          if (expected === "required") {
            assert.strictEqual(fix.run.state._tag, "Waiting");
            assert.deepStrictEqual(fix.attempts, []);
          } else {
            assert.strictEqual(fix.run.state._tag, "Succeeded");
            assert(Option.isNone(fix.approval));
            const tasks = yield* Ref.get(setup.tasks);
            assert.include(tasks[1] ?? "", "TypeError: failing CI log");
          }
          const { basis, condition, required } = Option.getOrThrow(fix.approvalDecision);
          assert.deepStrictEqual(
            [basis, condition, required],
            current === "required"
              ? ["loop", null, true]
              : ["condition", current, expected === "required"],
          );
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
          const fix = yield* waitForProgress(
            engine.inspect(fixId.value),
            ({ run }) => run.state._tag === "Waiting",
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
          const executed = yield* waitForProgress(Ref.get(setup.executions), (all) =>
            all.some(({ run }) => run.id === fixId.value),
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
          const fix = yield* waitForProgress(
            engine.inspect(fixId.value),
            ({ run }) => run.state._tag === "Waiting",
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
        const waiting = yield* waitForProgress(
          engine.inspect(fixId.value),
          ({ run }) => run.state._tag === "Waiting",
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

it.effect.each([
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
        yield* waitForFixTask(setup);
        yield* Ref.set(
          setup.observed,
          CheckSnapshot.make({ pullRequestState: "open", head, state }),
        );
        const monitor = yield* CiMonitor;

        yield* monitor.reconcile(fixtureInstance, Option.none());

        assert.strictEqual((yield* engine.inspect(sourceId)).run.state._tag, "AwaitingCi");
        if (outcome === "timed out") {
          yield* passCiDeadline(setup);

          yield* monitor.reconcile(fixtureInstance, Option.none());

          assert.strictEqual((yield* engine.inspect(sourceId)).run.state._tag, "Failed");
        }
        if (outcome === "admitted through unknown mergeability") {
          yield* Ref.set(setup.mergeable, "UNKNOWN");
        }
        yield* Deferred.succeed(completion, StepResult.make({ message: "Fixed", facts: [] }));
        yield* waitForProgress(Ref.get(setup.tasks), (all) => all.length === 3);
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
