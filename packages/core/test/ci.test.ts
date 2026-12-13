import { assert, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import {
  CiHandoff,
  describeUnverifiedHandoff,
  distinctEffects,
  UnverifiedHandoff,
  WorkflowRerun,
} from "../src/ci.ts";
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

it("preserves the public schema identifiers for workflow reruns and their run IDs", () => {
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
