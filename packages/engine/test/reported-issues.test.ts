import { assert, it } from "@effect/vitest";
import { Agent, AgentName } from "@usine/core/agent";
import { AttemptContext } from "@usine/core/attempt";
import { AgentFailure } from "@usine/core/attempt/failure";
import { IssueNumber } from "@usine/core/item";
import { jsonKey } from "@usine/core/json-key";
import { LoopName, reportedIssues } from "@usine/core/loop";
import { CommitSha } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { harvestFacts } from "@usine/core/step/harvest";
import { StepResult } from "@usine/core/step/result";
import { BotLogin, WorkerName } from "@usine/core/worker";
import { DateTime, Effect, Option, Result } from "effect";
import { TestClock } from "effect/testing";
import { plainRetry, RetryRequest } from "../src/engine/retry.ts";
import { Submission } from "../src/engine/submission.ts";
import type { StepExecution } from "../src/step-executor.ts";
import { RunStore } from "../src/store/store.ts";
import { noGreenLabels } from "./store/fixtures.ts";
import { withRunStore } from "./store/support.ts";
import { submission } from "./support.ts";

const baseCommit = CommitSha.make("a".repeat(40));
const bot = BotLogin.make("usine-test[bot]");

const report = (execution: StepExecution, message: string, createdAt: DateTime.Utc) =>
  Effect.gen(function* () {
    const store = yield* RunStore;
    return yield* harvestFacts(
      {
        attemptId: execution.attempt.id,
        repository: execution.repository,
        revision: execution.revision,
        baseCommit,
        payload: execution.event.payload,
        preparedAt: Option.none(),
        botLogin: Option.some(bot),
        agent: execution.agent,
        requiresCi: execution.requiresCi,
      },
      (command, args) => {
        if (command === "git") return Effect.succeed(args[0] === "rev-parse" ? [baseCommit] : []);
        if (args[1] !== "repos/basaltbytes/usine/issues/7")
          return Effect.fail(AgentFailure.make({ message: "HTTP 404" }));
        return Effect.succeed([
          jsonKey({
            number: 7,
            html_url: "https://github.com/basaltbytes/usine/issues/7",
            title: "Follow up",
            created_at: DateTime.formatIso(createdAt),
            user: { login: bot },
          }),
        ]);
      },
      store.attemptWindows(execution.attempt.id),
      reportedIssues(message),
    );
  });

it.effect.each([
  { retry: "plain", when: "first", expected: "records an issue opened during the first attempt" },
  { retry: "plain", when: "current", expected: "records an issue it opened itself" },
  {
    retry: "plain",
    when: "boundary",
    expected: "records an issue when both attempts share a second",
  },
  {
    retry: "plain",
    when: "overlap",
    expected: "rejects an issue opened while another run overlapped the first attempt",
  },
  { retry: "plain", when: "gap", expected: "rejects an issue opened between attempts" },
  { retry: "amended", when: "first", expected: "records an issue opened by the original agent" },
  {
    retry: "amended",
    when: "overlap",
    expected: "rejects an issue opened during the original agent's overlapping run",
  },
  {
    retry: "amended",
    when: "current",
    expected:
      "keeps its own issue and comment window while the original agent works on another run",
  },
] as const)("a $retry retry after failed verification $expected", ({ when, retry }) =>
  withRunStore(
    Effect.gen(function* () {
      const store = yield* RunStore;
      const runId = RunId.make("fix");
      const begin = (id: RunId) =>
        store.beginAttempt(id, WorkerName.make("local"), "local", Option.none());
      yield* store.recordAndClaim(
        Submission.make({ ...submission({ number: 1 }), itemMode: Option.some("shared") }),
        runId,
      );
      const first = yield* begin(runId);
      assert(first._tag === "AttemptStarted");
      yield* TestClock.adjust("1 second");
      const opened = yield* DateTime.now;
      const overlapWithOriginalAgent = Effect.gen(function* () {
        const other = RunId.make("triage");
        yield* store.recordAndClaim(
          Submission.make({
            ...submission({ number: 2 }),
            itemMode: Option.some("shared"),
            loop: LoopName.make("triage"),
          }),
          other,
        );
        const concurrent = yield* begin(other);
        assert(concurrent._tag === "AttemptStarted");
        yield* store.cancel(other);
      });
      if (when === "overlap") yield* overlapWithOriginalAgent;
      const wrong = yield* report(first.execution, "[usine:issue 8]", opened);
      assert.deepStrictEqual(wrong.unverifiedIssues, [
        { number: IssueNumber.make(8), check: "NotFound" },
      ]);
      const failed = yield* store.finishAttempt(
        first.execution.attempt,
        Result.fail(AgentFailure.make({ message: "Could not verify #8" })),
        "UnlessUnmatched",
        noGreenLabels,
      );
      assert.strictEqual(failed._tag, "RunFailed");

      if (when !== "boundary") yield* TestClock.adjust("1 second");
      const gap = yield* DateTime.now;
      if (when !== "boundary") yield* TestClock.adjust("1 second");
      const { task, agent } = first.execution;
      const otherAgent = Agent.make({ ...agent, name: AgentName.make("reviewer") });
      const request =
        retry === "plain"
          ? plainRetry
          : RetryRequest.make({
              requestedBy: Option.none(),
              amendment: Option.some(AttemptContext.make({ task, agent: otherAgent })),
            });
      yield* store.retry(runId, request, Option.none());
      const second = yield* begin(runId);
      assert(second._tag === "AttemptStarted");
      if (retry === "amended") {
        assert.strictEqual(second.execution.agent.name, otherAgent.name);
        if (when === "current") yield* overlapWithOriginalAgent;
      }
      const { own, overlapping } = yield* store.attemptWindows(second.execution.attempt.id);
      assert(Option.isSome(own));
      assert.deepStrictEqual(own.value.startedAt, second.execution.attempt.startedAt);
      assert.deepStrictEqual(
        overlapping.map(({ attemptId }) => attemptId),
        when === "boundary" ? [first.execution.attempt.id] : [],
      );

      const createdAt =
        when === "current" ? second.execution.attempt.startedAt : when === "gap" ? gap : opened;
      const message = "[usine:issue 7]";
      const harvest = yield* report(second.execution, message, createdAt);
      if (when === "gap" || when === "overlap") {
        assert.deepStrictEqual(harvest.unverifiedIssues, [
          { number: IssueNumber.make(7), check: "OutsideWindows" },
        ]);
        assert.deepStrictEqual(harvest.facts, []);
        return;
      }
      assert.deepStrictEqual(harvest.unverifiedIssues, []);
      yield* store.finishAttempt(
        second.execution.attempt,
        Result.succeed(StepResult.make({ message, ...harvest })),
        "UnlessUnmatched",
        noGreenLabels,
      );
      const { step } = yield* store.snapshot(runId);
      assert(Option.isSome(step.result));
      const [issue] = step.result.value.facts;
      assert(issue?._tag === "Issue");
      assert.strictEqual(issue.number, 7);
      assert.deepStrictEqual(issue.at, createdAt);
    }),
  ),
);
