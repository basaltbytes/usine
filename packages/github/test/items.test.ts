import { assert, describe, it } from "@effect/vitest";
import { Source } from "@usine/core/expression";
import { Option } from "effect";
import { gitHubApprovalNotes, gitHubPullRequest, kindStream, needsCiFix } from "../src/items.ts";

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

describe("gitHubPullRequest", () => {
  const review = (id: number, submittedAt: string | null) => ({
    author: null,
    state: submittedAt === null ? "PENDING" : "COMMENTED",
    body: "",
    submittedAt,
    url: `https://github.com/acme/project/pull/7#pullrequestreview-${id}`,
    commit: null,
  });
  const read = (
    reviews: ReadonlyArray<ReturnType<typeof review>>,
    kind: "issue" | "pr" = "pr",
    origin: { readonly isCrossRepository?: boolean } = {},
  ) =>
    gitHubPullRequest(kindStream(kind), {
      ...origin,
      additions: 412,
      deletions: 30,
      changedFiles: 9,
      headRefOid: "a".repeat(40),
      reviews: { totalCount: reviews.length, nodes: [...reviews] },
    });

  // Catches a link to an older review, or to one that its author hasn't submitted.
  it("links the newest submitted review", () => {
    const reading = read([
      review(2, "2026-12-29T12:00:00Z"),
      review(1, "2026-12-29T10:00:00Z"),
      review(3, null),
    ]);
    assert(Option.isSome(reading));
    assert.strictEqual(
      Option.getOrNull(reading.value.latestReview)?.href,
      "https://github.com/acme/project/pull/7#pullrequestreview-2",
    );
    const { additions, deletions, changedFiles, head } = reading.value.size;
    assert.deepStrictEqual(
      [additions, deletions, changedFiles, head],
      [412, 30, 9, "a".repeat(40)],
    );
  });

  // GitHub lists reviews from oldest to newest, and its times have no fraction of a second.
  it("links the last of two reviews submitted in the same second", () => {
    const at = "2026-12-29T12:00:00Z";
    const reading = read([review(4, at), review(5, at)]);
    assert.strictEqual(
      Option.getOrNull(Option.flatMap(reading, ({ latestReview }) => latestReview))?.href,
      "https://github.com/acme/project/pull/7#pullrequestreview-5",
    );
  });

  // Catches a payload from before usine read the field that passes for the repository's own branch.
  it.each([
    { payload: { isCrossRepository: true }, origin: "fork" },
    { payload: { isCrossRepository: false }, origin: "repository" },
    { payload: {}, origin: "unknown" },
  ])("reads the origin $origin from $payload", ({ payload, origin }) => {
    const reading = read([], "pr", payload);
    assert(Option.isSome(reading));
    assert.strictEqual(reading.value.origin, origin);
  });

  it("reads nothing from an issue", () => {
    assert.isTrue(Option.isNone(read([], "issue")));
  });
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
