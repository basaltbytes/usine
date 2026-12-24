import { assert, describe, it } from "@effect/vitest";
import { Effect, Fiber, Option } from "effect";
import { TestClock } from "effect/testing";
import { jsonKey } from "../src/json-key.ts";
import { CommitSha } from "../src/repository.ts";
import type { HarvestSpec } from "../src/step/harvest.ts";
import { type Answer, CommandFailed, harvest, HEAD, NEVER_ASKED, spec } from "./support/harvest.ts";

const sha = (digit: string) => CommitSha.make(digit.repeat(40));
const START = sha("1");
const MERGED = sha("c");

const PULL_71 = "gh api repos/acme/demo/pulls/71";
const pull = jsonKey({
  number: 71,
  html_url: "https://github.com/acme/demo/pull/71",
  state: "open",
  merged_at: null,
  head: { sha: HEAD, ref: "usine/fix", repo: { id: 1, full_name: "acme/demo" } },
  base: { repo: { id: 1 } },
});

const compare = (commit: CommitSha) =>
  `gh api repos/acme/demo/compare/release%2F1.0...${commit}?per_page=100 --paginate --jq .commits[] | [.sha, .parents[].sha] | join(" ")`;

/** Writes each commit, such as `b 1 c`, as a comparison line: the commit, then its parents. */
const lines = (commits: ReadonlyArray<string>): Answer =>
  Effect.succeed(commits.map((commit) => commit.split(" ").map(sha).join(" ")));

/** Harvests a push of `HEAD` by a Run that started on `start`, on a clock past every retry. */
const push = (before: Answer, after: Answer, start = START, overrides: Partial<HarvestSpec> = {}) =>
  Effect.gen(function* () {
    const running = yield* Effect.forkChild(
      harvest(
        [`${HEAD}\trefs/pull/71/head`],
        NEVER_ASKED,
        [
          [PULL_71, Effect.succeed([pull])],
          [compare(START), before],
          [compare(HEAD), after],
        ],
        {
          ...spec,
          requiresCi: true,
          payload: { headRefOid: start, baseRefName: "release/1.0" },
          ...overrides,
        },
      ),
    );
    yield* TestClock.adjust("1 minute");
    const harvested = yield* Fiber.join(running);
    assert.isTrue(Option.isNone(harvested.unverifiedHandoff));
    const pushed = harvested.facts.find((fact) => fact._tag === "PullRequest");
    assert(pushed?._tag === "PullRequest");
    assert.deepStrictEqual(pushed.head, Option.some(HEAD));
    return { ...harvested, mergedBase: pushed.mergedBase };
  });

/** The log fields that name the comparison. */
const compared = {
  attemptId: spec.attemptId,
  repository: spec.repository,
  head: HEAD,
  start: START,
  baseRefName: "release/1.0",
};

const comparisons = (commands: ReadonlyArray<string>) =>
  commands.filter((command) => command.includes("/compare/"));

describe("a push that only merges the base branch", () => {
  it.effect.each([
    { push: "one merge", before: ["1 a"], after: ["1 a", "b 1 c"], merged: "c" },
    {
      push: "two merges, by its newest base commit",
      before: ["1 a"],
      after: ["1 a", "e 1 c", "b e d"],
      merged: "d",
    },
    {
      push: "a merge made from the base branch",
      before: ["1 a"],
      after: ["1 a", "b c 1"],
      merged: "c",
    },
    {
      push: "a merge into a branch without commits of its own",
      before: [],
      after: ["b 1 c"],
      merged: "c",
    },
  ])("records the base commit of $push", ({ before, after, merged }) =>
    Effect.gen(function* () {
      const { mergedBase, warnings, infos } = yield* push(lines(before), lines(after));
      assert.deepStrictEqual(mergedBase, Option.some(sha(merged)));
      assert.deepStrictEqual(warnings, []);
      assert.deepInclude(infos, [
        "Checked whether the Run only merged the base branch",
        { ...compared, mergedBase: sha(merged) },
      ]);
    }),
  );

  it.effect.each([
    { push: "a merge and a commit", before: ["1 a"], after: ["1 a", "e 1 c", "b e"] },
    { push: "a commit without a merge", before: ["1 a"], after: ["1 a", "b 1"] },
    {
      push: "a merge of a new commit on top of the base",
      before: ["1 a"],
      after: ["1 a", "e c", "b 1 e"],
    },
    {
      push: "one merge of the base and of a new commit on top of it",
      before: ["1 a"],
      after: ["1 a", "e c", "b 1 e d"],
    },
    { push: "a rebase", before: ["1 a"], after: ["b c"] },
    {
      push: "a merge that drops the starting head",
      before: ["2 a", "1 2"],
      after: ["2 a", "b 2 c"],
    },
    { push: "a reset to the base", before: ["1 a"], after: [] },
  ])("records no base commit for $push", ({ before, after }) =>
    Effect.gen(function* () {
      const { mergedBase, warnings } = yield* push(lines(before), lines(after));
      assert.deepStrictEqual(mergedBase, Option.none());
      assert.deepStrictEqual(warnings, []);
    }),
  );

  it.effect.each([
    { run: "pushed nothing", start: HEAD, overrides: {} },
    { run: "no pull request started", start: START, overrides: { payload: { number: 12 } } },
  ])("compares nothing for a Run that $run", ({ start, overrides }) =>
    Effect.gen(function* () {
      const { mergedBase, commands } = yield* push(NEVER_ASKED, NEVER_ASKED, start, overrides);
      assert.deepStrictEqual(mergedBase, Option.none());
      assert.deepStrictEqual(comparisons(commands), []);
    }),
  );

  it.effect("compares again after a failed read", () =>
    Effect.gen(function* () {
      const reads = [Effect.fail(CommandFailed.make({ message: "HTTP 502" }))];
      const after = Effect.suspend(() => reads.shift() ?? lines(["1 a", "b 1 c"]));
      const { mergedBase, warnings } = yield* push(lines(["1 a"]), after);
      assert.deepStrictEqual(mergedBase, Option.some(MERGED));
      assert.lengthOf(warnings, 1);
      assert.include(warnings[0], "Could not compare the pull request with its base branch");
      assert.include(warnings[0], jsonKey({ message: "HTTP 502" }).slice(1, -1));
    }),
  );

  it.effect.each([
    {
      read: "fails",
      answer: Effect.fail(CommandFailed.make({ message: "HTTP 502" })),
      tries: 3,
      errorTag: "CommandFailed",
    },
    {
      read: "has invalid output",
      answer: Effect.succeed(["not a commit"]),
      tries: 3,
      errorTag: "SchemaError",
    },
    { read: "doesn't finish", answer: Effect.never, tries: 1, errorTag: "TimeoutError" },
  ])("still verifies the pull request when a comparison $read", ({ answer, tries, errorTag }) =>
    Effect.gen(function* () {
      const { mergedBase, commands, warnings } = yield* push(lines(["1 a"]), answer);
      assert.deepStrictEqual(mergedBase, Option.none());
      assert.lengthOf(
        commands.filter((command) => command === compare(HEAD)),
        tries,
      );
      const last = warnings.at(-1);
      assert.include(last, "its cycle stays charged");
      assert.include(last, jsonKey({ start: START }).slice(1, -1));
      assert.include(last, jsonKey({ errorTag }).slice(1, -1));
    }),
  );
});
