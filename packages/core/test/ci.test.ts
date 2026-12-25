import { assert, it } from "@effect/vitest";
import { Effect, Option, Result, Schema } from "effect";
import { isAutoRetryableFailure, isBranchUnpushed } from "../src/attempt/failure.ts";
import {
  BranchNotAtHead,
  PullRequestNotOpen,
  CiHandoff,
  describeUnverifiedHandoff,
  distinctEffects,
  UnverifiedHandoff,
  VerificationTimedOut,
  WorkflowRerun,
  WorkflowRunFacts,
  WorkflowRerunRefusedError,
  rerunEligibility,
  startingHead,
  unpushedBranchFailure,
  unverifiedHandoffFailure,
} from "../src/ci.ts";
import { PullRequestNumber } from "../src/item.ts";
import { CommitSha } from "../src/repository.ts";
it.effect("upgrades old CI changes to bound effects and removes duplicate actions", () =>
  Effect.gen(function* () {
    const item = { item: 12, add: ["ready"], remove: ["working"] };
    const wait = yield* Schema.decodeEffect(CiHandoff)({
      pullRequest: 71,
      head: "a".repeat(40),
      fixLoop: "fix",
      timeoutSeconds: 600,
      onGreen: [item, item],
    });
    assert.strictEqual(wait.onGreen[0]?.effect, "github.labels");
    assert.deepStrictEqual(wait.onGreen[0]?.args, item);
    assert.strictEqual(distinctEffects(wait.onGreen).length, 1);
  }),
);

it.effect("decodes a CI wait that an earlier version recorded as lacking the loop's labels", () =>
  Effect.gen(function* () {
    const head = "a".repeat(40);
    const stored = { pullRequest: 71, head, fixLoop: "fix", timeoutSeconds: 3600, onGreen: [] };
    const decode = Schema.decodeUnknownEffect(CiHandoff);
    assert.strictEqual((yield* decode(stored)).loopLabels, "unrecorded");
    assert.strictEqual(
      (yield* decode({ ...stored, loopLabels: "recorded" })).loopLabels,
      "recorded",
    );
  }),
);

it.effect.each([
  {
    stored: {
      _tag: "HeadMismatch",
      pullRequest: 71,
      handedOff: "c".repeat(40),
      head: "a".repeat(40),
    },
    described: `the handoff named head ${"c".repeat(40)} for pull request #71`,
  },
  {
    stored: { _tag: "PullRequestNotOpen", pullRequest: 71, state: "closed" },
    described: "pull request #71 was closed",
  },
])(
  "decodes and describes $stored._tag, which versions with a CI handoff recorded",
  ({ stored, described }) =>
    Effect.gen(function* () {
      const reason = yield* Schema.decodeUnknownEffect(UnverifiedHandoff)(stored);
      assert.strictEqual(reason._tag, stored._tag);
      assert.include(describeUnverifiedHandoff(reason), described);
    }),
);

it("leaves a finished attempt whose verification couldn't read GitHub to the operator", () => {
  const reason = VerificationTimedOut.make({ seconds: 30 });
  const failure = unverifiedHandoffFailure(reason);
  assert(failure._tag === "InfraFailure");
  assert.isFalse(isAutoRetryableFailure(failure));
  assert.strictEqual(failure.cause, reason);
  assert.include(failure.message, "within 30 seconds");
});

it.each([
  { checkout: "a branch that isn't on origin", retries: true },
  { checkout: "a branch behind the checkout", branchHead: "b".repeat(40), retries: false },
  {
    checkout: "a local branch at the unmoved head of the run's pull request",
    payload: { number: 71, headRefOid: "a".repeat(40) },
    retries: false,
  },
])("retries a finished session's attempt only for an unpushed branch: $checkout", (example) => {
  const reason = BranchNotAtHead.make({
    branch: "usine/fix",
    branchHead: Option.map(Option.fromNullishOr(example.branchHead), CommitSha.make),
    head: CommitSha.make("a".repeat(40)),
  });
  const failure = unpushedBranchFailure(reason, example.payload ?? { number: 12 });
  assert.strictEqual(Option.exists(failure, isAutoRetryableFailure), example.retries);
  if (Option.isSome(failure)) {
    assert.strictEqual(
      failure.value.message,
      "The agent session ended without pushing its branch.",
    );
    // The key limits the failure to one retry in a run.
    assert.isTrue(isBranchUnpushed(failure.value));
    assert.strictEqual(failure.value.cause, reason);
  }
});

it("doesn't report an unpushed branch for a pull request that is closed", () => {
  const reason = PullRequestNotOpen.make({
    pullRequest: PullRequestNumber.make(71),
    state: "closed",
  });
  assert.isTrue(Option.isNone(unpushedBranchFailure(reason, { number: 12 })));
});

it("returns no starting head for a run that an issue started", () => {
  assert.isTrue(Option.isNone(startingHead({ number: 12 })));
});

it("preserves the public schema identifiers for workflow reruns and their run IDs", () => {
  assert.strictEqual(WorkflowRunFacts.identifier, "WorkflowRunFacts");
  assert.strictEqual(WorkflowRerunRefusedError.identifier, "@usine/core/WorkflowRerunRefusedError");
  assert.strictEqual(WorkflowRerun.identifier, "WorkflowRerun");
  assert.strictEqual(WorkflowRerun.fields.workflowRunId.identifier, "WorkflowRunId");
});

it.effect("requires a repository, a positive workflow run ID and a choice of jobs", () =>
  Effect.gen(function* () {
    const decode = Schema.decodeUnknownEffect(WorkflowRerun);
    const input = { repository: "owner/repo", workflowRunId: 12345678901, failedOnly: false };
    const request = yield* decode(input);
    assert.strictEqual(request.workflowRunId, input.workflowRunId);
    assert.isFalse(request.failedOnly);
    yield* Effect.flip(decode({ ...input, repository: "repo" }));
    yield* Effect.flip(decode({ ...input, workflowRunId: 0 }));
    yield* Effect.flip(decode({ ...input, workflowRunId: 1.5 }));
    yield* Effect.flip(decode({ ...input, failedOnly: "false" }));
  }),
);

it.effect(
  "limits completed pull request and default branch runs to two reruns on their original head",
  () =>
    Effect.gen(function* () {
      const request = yield* Schema.decodeEffect(WorkflowRerun)({
        repository: "Owner/Repo",
        workflowRunId: 42,
        failedOnly: true,
      });
      const decode = Schema.decodeUnknownEffect(WorkflowRunFacts);
      const run = yield* decode({
        repository: "owner/repo",
        workflowRunId: 42,
        head: "a".repeat(40),
        attempt: 1,
        completed: true,
        scope: "pull_request",
      });
      assert.deepStrictEqual(rerunEligibility(request, run), Result.succeed(run.head));
      const second = yield* decode({ ...run, scope: "default_branch", attempt: 2 });
      assert.deepStrictEqual(rerunEligibility(request, second), Result.succeed(run.head));
      yield* Effect.flip(decode({ ...run, attempt: 0 }));
      for (const [fields, reason] of [
        [{ repository: "other/repo" }, "mismatch"],
        [{ workflowRunId: 43 }, "mismatch"],
        [{ scope: "other" }, "out_of_scope"],
        [{ completed: false }, "unfinished"],
        [{ attempt: 3 }, "limit"],
        [{ attempt: 4 }, "limit"],
      ] as const) {
        const refused = yield* decode({ ...run, ...fields });
        const result = rerunEligibility(request, refused);
        assert(Result.isFailure(result));
        assert.strictEqual(result.failure._tag, "WorkflowRerunRefusedError");
        assert.strictEqual(result.failure.reason, reason);
        assert.strictEqual(result.failure.workflowRunId, request.workflowRunId);
        assert.strictEqual(result.failure.head, run.head);
      }
    }),
);
