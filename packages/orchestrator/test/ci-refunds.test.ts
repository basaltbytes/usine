// @module-tag timing
import { ObservedCheckName } from "@usine/core/check-run";
import { FactoryDepth } from "@usine/core/factory-event";
import { gitHubPluginName } from "@usine/github/items";
import { jsonKey } from "@usine/core/json-key";
import { assert, it } from "@effect/vitest";
import { NodeServices } from "@effect/platform-node";
import { LoopFile } from "@usine/config/loop";
import { AttemptTask, emptyAttemptWindows } from "@usine/core/attempt";
import { CiPassed, CiPolicy } from "@usine/core/ci";
import { declaredWorkers, runView } from "../src/operator/projection.ts";
import { runNeedsAttention } from "../src/board/items.ts";
import { CycleGeneration, CycleLimit } from "@usine/core/cycle-budget";
import { DedupKey } from "@usine/core/event";
import { CommitSha, RepositoryRevision } from "@usine/core/repository";
import { harvestFacts } from "@usine/core/step/harvest";
import { StepResult } from "@usine/core/step/result";
import { CycleBudgets } from "@usine/engine/cycle-budget";
import { RunEngine } from "@usine/engine/engine";
import type { StepExecution } from "@usine/engine/step-executor";
import { LoadedInstance } from "@usine/config/instance";
import { ExpressionEngine } from "@usine/expression/expression-engine";
import { CheckSnapshot } from "@usine/github/checks";
import { GitHubApiError } from "@usine/github/github-app";
import { DateTime, Effect, Layer, Logger, Option, Ref } from "effect";
import { CiMonitor } from "../src/ci/ci.ts";
import { noApprovalNotes } from "../src/approval.ts";
import { triggerSubmission } from "../src/trigger-submission.ts";
import { gitHubItemKey } from "@usine/github/item";
import {
  repository,
  base,
  head,
  failedCheck,
  failedStatus,
  agent,
  loop,
  instance,
  payload,
  scenario,
  waitForFixTask,
  passCiDeadline,
  openWait,
  waitForProgress,
} from "./support/reconcile.ts";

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
  it.effect(`red CI starts one ${refunded ? "refunded" : "charged"} fix when ${scenarioName}`, () =>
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
          yield* passCiDeadline(setup);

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

const mergeHead = CommitSha.make("b".repeat(40));

/** Harvests a checkout whose only new commit merges the base branch into the failed head. */
const mergeBase = (execution: StepExecution) =>
  harvestFacts(
    {
      attemptId: execution.attempt.id,
      repository: execution.repository,
      revision: execution.revision,
      baseCommit: head,
      payload: execution.event.payload,
      preparedAt: Option.none(),
      botLogin: Option.none(),
      agent: execution.agent,
      requiresCi: execution.requiresCi,
    },
    (_command, [name, path = ""]) => {
      if (path.includes(`/compare/main...${head}`)) return Effect.succeed([`${head} ${base}`]);
      if (path.includes(`/compare/main...${mergeHead}`))
        return Effect.succeed([`${head} ${base}`, `${mergeHead} ${head} ${"e".repeat(40)}`]);
      if (path.includes("/activity?")) return Effect.succeed([`${base} ${"e".repeat(40)}`]);
      if (name === "api")
        return Effect.succeed([
          jsonKey([
            {
              number: 815,
              html_url: `https://github.com/${repository}/pull/815`,
              state: "open",
              merged_at: null,
              head: { sha: mergeHead, ref: "change", repo: { id: 1, full_name: repository } },
              base: { repo: { id: 1 } },
            },
          ]),
        ]);
      if (name === "ls-remote") return Effect.succeed([`${mergeHead}\trefs/heads/change`]);
      if (name === "rev-parse") return Effect.succeed([mergeHead]);
      return Effect.succeed(name === "branch" ? ["change"] : []);
    },
    Effect.succeed(emptyAttemptWindows),
  ).pipe(
    Effect.map((harvest) => StepResult.make({ message: "Merged the base branch.", ...harvest })),
    Effect.orDie,
  );

it.live("a CI wait that ends on a conflict starts a refunded fix when the fix only merges", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixtureInstance = yield* instance;
      const fixturePayload = yield* payload;
      const fixLoop = LoopFile.make({
        ...loop,
        maxCycles: CycleLimit.make(1),
        ci: Option.some(CiPolicy.make({ fixLoop: loop.name, timeoutSeconds: 3600 })),
      });
      const configured = LoadedInstance.make({ ...fixtureInstance, loops: [fixLoop] });
      const setup = yield* scenario(3600, configured, mergeBase);
      yield* Effect.gen(function* () {
        const engine = yield* RunEngine;
        const sourceId = yield* openWait(setup.timeoutSeconds);
        yield* Ref.set(
          setup.observed,
          CheckSnapshot.make({ pullRequestState: "open", head, state: "conflict" }),
        );
        yield* (yield* CiMonitor).reconcile(configured, Option.none());
        const source = yield* engine.inspect(sourceId);
        assert(source.run.state._tag === "HandedOff");
        assert.include(source.run.state.reason, "conflicts with its base branch");
        const { fixRunId } = source.run.state;
        const fix = yield* waitForProgress(
          engine.inspect(fixRunId),
          ({ run }) => run.state._tag === "AwaitingCi" || run.state._tag === "Failed",
        );
        assert.strictEqual(fix.run.state._tag, "AwaitingCi");
        yield* engine.settleCi(fixRunId, mergeHead, CiPassed.make());

        const expressions = yield* ExpressionEngine;
        const next = yield* triggerSubmission(expressions, {
          source: gitHubPluginName,
          subject: Option.none(),
          factoryDepth: FactoryDepth.make(0),
          loop: fixLoop,
          agent: agent.agent,
          dedupKey: DedupKey.make("next-fix"),
          cycleGeneration: CycleGeneration.make(0),
          itemKey: gitHubItemKey(repository, 815),
          lanes: Option.none(),
          labels: Option.none(),
          stream: { labels: true, subject: "item" },
          approvalNotes: noApprovalNotes,
          payload: fixturePayload,
          receivedAt: yield* DateTime.now,
          repository: fixtureInstance.config.repos[0] ?? assert.fail("missing repo"),
          revision: RepositoryRevision.make(mergeHead),
          task: AttemptTask.make("Fix again"),
        });
        assert.strictEqual((yield* engine.submit(next))._tag, "Claimed");
      }).pipe(Effect.provide(setup.runtime));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);
