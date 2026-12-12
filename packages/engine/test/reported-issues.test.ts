import { assert, it } from "@effect/vitest";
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
import { plainRetry } from "../src/engine/retry.ts";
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
  { expected: "records an issue opened during the first attempt", when: "first" },
  { expected: "records an issue when both attempts share a second", when: "boundary" },
  {
    expected: "rejects an issue opened while another run overlapped the first attempt",
    when: "overlap",
  },
  { expected: "rejects an issue opened between attempts", when: "gap" },
] as const)("a retry after failed verification $expected", ({ when }) =>
  withRunStore(
    Effect.gen(function* () {
      const store = yield* RunStore;
      const runId = RunId.make("fix");
      const begin = (id: RunId) =>
        store.beginAttempt(id, WorkerName.make("local"), "local", Option.none());
      yield* store.recordAndClaim(submission({ number: 1 }), runId);
      const first = yield* begin(runId);
      assert(first._tag === "AttemptStarted");
      yield* TestClock.adjust("1 second");
      const opened = yield* DateTime.now;
      if (when === "overlap") {
        const other = RunId.make("triage");
        yield* store.recordAndClaim(
          Submission.make({ ...submission({ number: 2 }), loop: LoopName.make("triage") }),
          other,
        );
        const concurrent = yield* begin(other);
        assert(concurrent._tag === "AttemptStarted");
        yield* store.cancel(other);
      }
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
      const createdAt = when === "gap" ? yield* DateTime.now : opened;
      if (when !== "boundary") yield* TestClock.adjust("1 second");
      yield* store.retry(runId, plainRetry, Option.none());
      const second = yield* begin(runId);
      assert(second._tag === "AttemptStarted");
      const { own, overlapping } = yield* store.attemptWindows(second.execution.attempt.id);
      assert(Option.isSome(own));
      assert.deepStrictEqual(own.value.startedAt, second.execution.attempt.startedAt);
      assert.deepStrictEqual(
        overlapping.map(({ attemptId }) => attemptId),
        when === "boundary" ? [first.execution.attempt.id] : [],
      );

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
      assert.deepStrictEqual(issue.at, opened);
    }),
  ),
);
