import { assert, it } from "@effect/vitest";
import { Effect, Option, Schema } from "effect";
import {
  CiHandoff,
  CiLabelMutation,
  describeUnverifiedHandoff,
  greenLabelMutations,
  UnverifiedHandoff,
} from "../src/ci.ts";
import { PullRequestNumber } from "../src/item.ts";
import { GitHubLabelName } from "../src/label.ts";
import { LoopGreenLabels, LoopLabelChange } from "../src/loop.ts";

const labels = (...names: ReadonlyArray<string>) => names.map((name) => GitHubLabelName.make(name));
const issue = PullRequestNumber.make(12);
const pullRequest = PullRequestNumber.make(71);

it("returns the item's change, then the pull request's change", () => {
  const green = LoopGreenLabels.make({
    remove: labels("agent-in-progress"),
    pullRequest: Option.some(LoopLabelChange.make({ add: labels("ready-for-review") })),
  });
  assert.deepStrictEqual(greenLabelMutations(green, Option.some(issue), pullRequest), [
    CiLabelMutation.make({ item: issue, add: [], remove: labels("agent-in-progress") }),
    CiLabelMutation.make({ item: pullRequest, add: labels("ready-for-review"), remove: [] }),
  ]);
});

it("leaves out changes without a label and the item's change of a run without an item", () => {
  const green = LoopGreenLabels.make({
    add: labels("done"),
    pullRequest: Option.some(LoopLabelChange.make({})),
  });
  assert.deepStrictEqual(greenLabelMutations(green, Option.none(), pullRequest), []);
  assert.deepStrictEqual(
    greenLabelMutations(LoopGreenLabels.make({}), Option.some(issue), pullRequest),
    [],
  );
});

it("applies a pull request loop's change once when its item is the pull request", () => {
  const green = LoopGreenLabels.make({ add: labels("ready-for-review") });
  assert.deepStrictEqual(greenLabelMutations(green, Option.some(pullRequest), pullRequest), [
    CiLabelMutation.make({ item: pullRequest, add: labels("ready-for-review"), remove: [] }),
  ]);
});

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
