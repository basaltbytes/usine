import { assert, describe, it } from "@effect/vitest";
import { Source } from "@usine/core/expression";
import { Option } from "effect";
import { gitHubApprovalNotes, needsCiFix } from "../src/items.ts";

describe("needsCiFix", () => {
  it.each([
    { checks: "FAILURE", needed: true },
    { checks: "PENDING", needed: false },
  ] as const)(
    "an open pull request whose checks report $checks needs a fix: $needed",
    ({ checks, needed }) => {
      assert.strictEqual(
        needsCiFix({
          state: "OPEN",
          merged: false,
          mergeable: "MERGEABLE",
          statusCheckRollup: { state: checks },
        }),
        needed,
      );
    },
  );
});

describe("gitHubApprovalNotes", () => {
  const at = "2026-10-30T12:00:00Z";
  const payload = {
    labelEvents: {
      ready: { actor: { login: "alice", type: "User" }, createdAt: at },
      triaged: { actor: { login: "usine", type: "Bot" }, createdAt: at },
      urgent: { actor: null, createdAt: at },
    },
  };
  // The header names this label as what asks for the approval, so a wrong one blames another person.
  it.each([
    { policy: 'item.labelEvents["ready"].actor.type != "User"', label: "ready" },
    { policy: "item.labelEvents['ready'].actor.type != 'User'", label: "ready" },
    {
      policy: 'item.labelEvents["ready"].actor != item.labelEvents["triaged"].actor',
      label: "triaged",
    },
    {
      policy: 'has(item.labelEvents["missing"]) || item.labelEvents["urgent"] != null',
      label: "urgent",
    },
    { policy: 'item.labelEvents["missing"].actor.type != "User"', label: null },
    { policy: 'item.labels.nodes.exists(label, label.name == "ready")', label: null },
  ])("takes $label from the condition $policy", ({ policy, label }) => {
    const { askLabel, required } = gitHubApprovalNotes("app", Source.make(policy), payload);
    assert.strictEqual(Option.getOrNull(askLabel), label);
    assert.isTrue(Option.isNone(required));
  });

  it("names the account of every label, or none for an account that GitHub doesn't name", () => {
    const { labels } = gitHubApprovalNotes("app", Source.make("true"), payload);
    assert.deepStrictEqual(
      labels.map(({ label, actor, actorType }) => [label, actor, actorType]),
      [
        ["ready", "alice", "User"],
        ["triaged", "usine", "Bot"],
        ["urgent", null, null],
      ],
    );
  });
});
