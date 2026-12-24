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

const urlOf = (number: number) => `https://github.com/acme/demo/pull/${number}`;
const pull = (number: number): readonly [string, Answer] => [
  `gh api repos/acme/demo/pulls/${number}`,
  Effect.succeed([
    jsonKey({
      number,
      html_url: urlOf(number),
      state: "open",
      merged_at: null,
      head: { sha: HEAD, ref: "usine/fix", repo: { id: 1, full_name: "acme/demo" } },
      base: { repo: { id: 1 } },
    }),
  ]),
];

const compare = (commit: CommitSha) =>
  `gh api repos/acme/demo/compare/release%2F1.0...${commit}?per_page=100 --paginate --jq .commits[] | [.sha, .parents[].sha] | join(" ")`;

const ACTIVITY =
  'gh api repos/acme/demo/activity?ref=refs%2Fheads%2Frelease%2F1.0&per_page=100 --jq .[] | [.before, .after] | join(" ")';

/**
 * Writes each commit, such as `b 1 c`, as a comparison line: the commit, then its parents. Writes a
 * push to the base branch, such as `a c`, as the head before it, then the head after it.
 */
const lines = (commits: ReadonlyArray<string>): Answer =>
  Effect.succeed(commits.map((commit) => commit.split(" ").map(sha).join(" ")));

/** The payload of pull request 71 when the Run started. */
const trigger = { url: urlOf(71), headRefOid: START, baseRefName: "release/1.0" };

interface Push {
  /** The commits that the starting head and the pushed head have and the base branch lacks. */
  readonly before: Answer;
  readonly after: Answer;
  /** The pushes to the base branch, newest first. */
  readonly activity?: Answer;
  readonly payload?: HarvestSpec["payload"];
  /** The open pull requests at the pushed head. */
  readonly open?: ReadonlyArray<number>;
}

/** Harvests a push of `HEAD` by a Run that pull request 71 started, on a clock past every retry. */
const push = ({
  before,
  after,
  activity = lines(["c d", "a c"]),
  payload = trigger,
  open = [71],
}: Push) =>
  Effect.gen(function* () {
    const running = yield* Effect.forkChild(
      harvest(
        open.map((number) => `${HEAD}\trefs/pull/${number}/head`),
        NEVER_ASKED,
        [...open.map(pull), [compare(START), before], [compare(HEAD), after], [ACTIVITY, activity]],
        { ...spec, requiresCi: true, payload },
      ),
    );
    yield* TestClock.adjust("1 minute");
    const harvested = yield* Fiber.join(running);
    assert.isTrue(Option.isNone(harvested.unverifiedHandoff));
    const pushed = harvested.facts.flatMap((fact) => (fact._tag === "PullRequest" ? [fact] : []));
    assert.deepStrictEqual(
      pushed.map(({ number, head }) => [number, head]),
      open.map((number) => [number, Option.some(HEAD)]),
    );
    return { ...harvested, mergedBases: pushed.map(({ mergedBase }) => mergedBase) };
  });

/** The log fields that name the comparison. */
const compared = {
  attemptId: spec.attemptId,
  repository: spec.repository,
  pullRequest: 71,
  head: HEAD,
  start: START,
  baseRefName: "release/1.0",
};

const readsOfCheck = (commands: ReadonlyArray<string>) =>
  commands.filter((command) => command.includes("/compare/") || command === ACTIVITY);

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
      const { mergedBases, warnings, infos } = yield* push({
        before: lines(before),
        after: lines(after),
      });
      assert.deepStrictEqual(mergedBases, [Option.some(sha(merged))]);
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
      const { mergedBases, warnings } = yield* push({
        before: lines(before),
        after: lines(after),
        activity: NEVER_ASKED,
      });
      assert.deepStrictEqual(mergedBases, [Option.none()]);
      assert.deepStrictEqual(warnings, []);
    }),
  );

  it.effect("records the base head of the trigger without reading the pushes to the base", () =>
    Effect.gen(function* () {
      const { mergedBases, commands } = yield* push({
        before: lines(["1 a"]),
        after: lines(["1 a", "b 1 c"]),
        payload: { ...trigger, baseRefOid: MERGED },
      });
      assert.deepStrictEqual(mergedBases, [Option.some(MERGED)]);
      assert.deepStrictEqual(readsOfCheck(commands), [compare(START), compare(HEAD)]);
    }),
  );

  it.effect.each([
    { listed: "by its push", after: ["1 a", "e 1 c", "b e d"], activity: ["d f", "c d"] },
    {
      listed: "only as the head before the oldest push",
      after: ["1 a", "b 1 d"],
      activity: ["e f", "d e"],
    },
  ])("records a later base head than the trigger's, listed $listed", ({ after, activity }) =>
    Effect.gen(function* () {
      const { mergedBases } = yield* push({
        before: lines(["1 a"]),
        after: lines(after),
        payload: { ...trigger, baseRefOid: MERGED },
        activity: lines(activity),
      });
      assert.deepStrictEqual(mergedBases, [Option.some(sha("d"))]);
    }),
  );

  // Pull request 72 merged side commit `e` into the base as `c`, so the base contains `e`.
  it.effect.each([
    { merge: "a side commit", after: ["1 a", "b 1 e"] },
    { merge: "a base head, then a side commit", after: ["1 a", "f 1 c", "b f e"] },
    { merge: "a side commit, then a base head", after: ["1 a", "f 1 e", "b f c"] },
    { merge: "a base head and a side commit at once", after: ["1 a", "b 1 c e"] },
  ])("records no base commit for a merge of $merge that the base contains", ({ after }) =>
    Effect.gen(function* () {
      const { mergedBases, warnings, infos } = yield* push({
        before: lines(["1 a"]),
        after: lines(after),
        payload: { ...trigger, baseRefOid: MERGED },
        activity: lines(["a c"]),
      });
      assert.deepStrictEqual(mergedBases, [Option.none()]);
      assert.deepStrictEqual(warnings, []);
      assert.deepInclude(infos, [
        "The Run merged commits that aren't known heads of the base branch",
        { ...compared, commits: [sha("e")] },
      ]);
    }),
  );

  it.effect("records the base commit only on the pull request that started the Run", () =>
    Effect.gen(function* () {
      const { mergedBases } = yield* push({
        before: lines(["1 a"]),
        after: lines(["1 a", "b 1 c"]),
        open: [70, 71],
      });
      assert.deepStrictEqual(mergedBases, [Option.none(), Option.some(MERGED)]);
    }),
  );

  it.effect.each([
    {
      run: "pushed nothing",
      payload: { ...trigger, headRefOid: HEAD },
      skipped: { head: HEAD, reason: "The Run pushed no new head" },
    },
    {
      run: "pushed to another pull request",
      payload: { ...trigger, url: urlOf(12) },
      skipped: {
        startedBy: urlOf(12),
        pullRequests: [71],
        reason: "The Run pushed to another pull request than the one that started it",
      },
    },
    {
      run: "started on the same number in another repository",
      payload: { ...trigger, url: "https://github.com/acme/other/pull/71" },
      skipped: {
        startedBy: "https://github.com/acme/other/pull/71",
        pullRequests: [71],
        reason: "The Run pushed to another pull request than the one that started it",
      },
    },
    {
      run: "no pull request started",
      payload: { url: "https://github.com/acme/demo/issues/12" },
      skipped: { reason: "The trigger payload has no valid pull request head and base branch" },
    },
    {
      run: "started on a pull request with an empty base branch",
      payload: { ...trigger, baseRefName: "" },
      skipped: { reason: "The trigger payload has no valid pull request head and base branch" },
    },
    {
      run: "started on a pull request with a malformed head commit",
      payload: { ...trigger, headRefOid: "main" },
      skipped: { reason: "The trigger payload has no valid pull request head and base branch" },
    },
    {
      run: "started on a pull request with a malformed base commit",
      payload: { ...trigger, baseRefOid: "main" },
      skipped: { reason: "The trigger payload has no valid pull request head and base branch" },
    },
  ])("reads nothing and logs why for a Run that $run", ({ payload, skipped }) =>
    Effect.gen(function* () {
      const { mergedBases, commands, infos } = yield* push({
        before: NEVER_ASKED,
        after: NEVER_ASKED,
        activity: NEVER_ASKED,
        payload,
      });
      assert.deepStrictEqual(mergedBases, [Option.none()]);
      assert.deepStrictEqual(readsOfCheck(commands), []);
      assert.deepInclude(infos, [
        "Skipped the check for a base branch merge",
        { attemptId: spec.attemptId, repository: spec.repository, ...skipped },
      ]);
    }),
  );

  it.effect("compares again after a failed read", () =>
    Effect.gen(function* () {
      const reads = [Effect.fail(CommandFailed.make({ message: "HTTP 502" }))];
      const { mergedBases, warnings } = yield* push({
        before: lines(["1 a"]),
        after: Effect.suspend(() => reads.shift() ?? lines(["1 a", "b 1 c"])),
      });
      assert.deepStrictEqual(mergedBases, [Option.some(MERGED)]);
      assert.lengthOf(warnings, 1);
      assert.include(
        warnings[0],
        `Could not read the comparison of release/1.0 with ${HEAD} on GitHub; retrying`,
      );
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
      errorTag: "HarvestError",
    },
    { read: "doesn't finish", answer: Effect.never, tries: 1, errorTag: "TimeoutError" },
  ])("still verifies the pull request when a read $read", ({ answer, tries, errorTag }) =>
    Effect.gen(function* () {
      const merge = { before: lines(["1 a"]), after: lines(["1 a", "b 1 c"]) };
      for (const [command, what, failing] of [
        [compare(HEAD), `the comparison of release/1.0 with ${HEAD}`, { ...merge, after: answer }],
        [ACTIVITY, "the last pushes to release/1.0", { ...merge, activity: answer }],
      ] as const) {
        const { mergedBases, commands, warnings } = yield* push(failing);
        assert.deepStrictEqual(mergedBases, [Option.none()]);
        assert.lengthOf(
          commands.filter((ran) => ran === command),
          tries,
        );
        assert.lengthOf(
          warnings.filter((line) => line.includes(`Could not read ${what} on GitHub; retrying`)),
          tries - 1,
        );
        const last = warnings.at(-1);
        assert.include(last, "it gets no refund for a base merge");
        assert.include(last, jsonKey({ start: START }).slice(1, -1));
        assert.include(last, jsonKey({ errorTag }).slice(1, -1));
      }
    }),
  );
});
