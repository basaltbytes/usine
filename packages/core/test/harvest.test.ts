import { jsonKey } from "../src/json-key.ts";
import { assert, describe, it } from "@effect/vitest";
import { Clock, DateTime, Effect, Fiber, Logger, Option, Schema } from "effect";
import { TestClock } from "effect/testing";
import { AttemptId, type AttemptWindow } from "../src/attempt/attempt.ts";
import { CommitSha } from "../src/repository.ts";
import { HarvestError, type HarvestSpec, harvestPostedComments } from "../src/step/harvest.ts";
import type { StepResultFact } from "../src/step/result.ts";
import { OperatorLogin } from "../src/operator.ts";
import {
  ownWindow,
  singleAttemptRun,
  type Answer,
  BASE,
  BOT,
  CommandFailed,
  harvest,
  HEAD,
  NEVER_ASKED,
  PULL_REQUESTS,
  spec,
  VIEWER,
  window,
} from "./support/harvest.ts";

const OTHER = CommitSha.make("c".repeat(40));

/**
 * Returns GitHub's REST response for a pull request into `acme/demo`, which has repository ID 1,
 * whose head is `sha`. It's open and comes from `acme/demo` unless `state`, `mergedAt`, or `repo`
 * say otherwise.
 */
const pullResponse = (
  number: number,
  sha: CommitSha,
  {
    state = "open",
    mergedAt = null,
    repo = { id: 1, full_name: "acme/demo" },
  }: {
    state?: string;
    mergedAt?: string | null;
    repo?: { readonly id: number; readonly full_name: string };
  } = {},
) => ({
  number,
  html_url: `https://github.com/acme/demo/pull/${number}`,
  state,
  merged_at: mergedAt,
  head: { sha, ref: "usine/fix", repo },
  base: { repo: { id: 1 } },
});

const GH_FAILED = CommandFailed.make({ message: "gh exited with code 1" });
const PULL_71 = "gh api repos/acme/demo/pulls/71";
const LS_REMOTE = "git ls-remote origin refs/heads/* refs/pull/*/head";
const SINCE = "2026-10-19T12:00:00Z";
const ISSUE_COMMENTS = `gh api repos/acme/demo/issues/12/comments?since=${SINCE}&per_page=100 --paginate --slurp`;
const pages = (...items: ReadonlyArray<object>): Answer => Effect.succeed([jsonKey([items])]);
/** Returns `text` with the developer Agent's signature and a trailing newline. */
const signed = (text: string) => `${text}\n\n— usine agent: developer\n`;
const comments = (facts: ReadonlyArray<StepResultFact>) =>
  facts.flatMap((fact) => (fact._tag === "Comment" ? [[fact.kind, fact.url.href]] : []));

/** Returns a spec for pull request 71 or issue 12 of `acme/demo`, prepared at 12:00:00.250. */
const itemRun = (path: "pull/71" | "issues/12"): HarvestSpec => ({
  ...spec,
  payload: { number: Number(path.split("/")[1]), url: `https://github.com/acme/demo/${path}` },
});

describe("harvesting an Attempt's facts", () => {
  it.effect("asks GitHub nothing and warns of nothing when the final commit was never pushed", () =>
    Effect.gen(function* () {
      const { facts, commands, warnings } = yield* harvest(
        [`${OTHER}\trefs/heads/main`, `${BASE}\trefs/pull/7/head`],
        Effect.fail(CommandFailed.make({ message: "gh exited with code 1" })),
      );
      assert.deepStrictEqual(
        facts.map((fact) => fact._tag),
        ["Commit"],
      );
      assert.notInclude(commands, PULL_REQUESTS);
      assert.deepStrictEqual(warnings, []);
    }),
  );

  it.effect("records the pull request whose head is the pushed final commit", () =>
    Effect.gen(function* () {
      const json1 = jsonKey([[pullResponse(71, HEAD), pullResponse(5, OTHER)]]);
      const { facts, warnings } = yield* harvest(
        [`${OTHER}\trefs/heads/main`, `${HEAD}\trefs/heads/usine/fix`],
        Effect.succeed([json1]),
      );
      assert.deepStrictEqual(
        facts.flatMap((fact) => (fact._tag === "PullRequest" ? [fact.number] : [])),
        [71],
      );
      assert.deepStrictEqual(
        facts.flatMap((fact) => (fact._tag === "PullRequest" ? Option.toArray(fact.head) : [])),
        [HEAD],
      );
      assert.deepStrictEqual(
        facts.flatMap((fact) => (fact._tag === "PullRequest" ? Option.toArray(fact.base) : [])),
        [BASE],
      );
      assert.deepStrictEqual(warnings, []);
    }),
  );

  it.effect.each([
    { pullRequestHead: HEAD, verified: [71] },
    { pullRequestHead: OTHER, verified: [] },
  ])(
    "verifies a detached HEAD's pull request ref read by number only at head $pullRequestHead",
    ({ pullRequestHead, verified }) =>
      Effect.gen(function* () {
        const { facts, unverifiedHandoff } = yield* harvest(
          [`${HEAD}\trefs/pull/71/head`],
          NEVER_ASKED,
          [[PULL_71, Effect.succeed([jsonKey(pullResponse(71, pullRequestHead))])]],
          { ...spec, requiresCi: true },
        );
        assert.deepStrictEqual(
          facts.flatMap((fact) => (fact._tag === "PullRequest" ? [fact.number] : [])),
          verified,
        );
        assert.deepStrictEqual(
          Option.map(unverifiedHandoff, ({ _tag }) => _tag),
          verified.length === 0 ? Option.some("PullRequestNotFound") : Option.none(),
        );
      }),
  );

  it.effect.each([
    {
      pullRequest: "from a renamed repository with the Run's repository ID",
      response: { repo: { id: 1, full_name: "acme/renamed" } },
      verified: [71],
      reason: Option.none(),
    },
    {
      pullRequest: "from another repository",
      response: { repo: { id: 2, full_name: "someone/demo" } },
      verified: [],
      reason: Option.some("RepositoryMismatch"),
    },
    {
      pullRequest: "that is closed",
      response: { state: "closed" },
      verified: [],
      reason: Option.some("PullRequestNotFound"),
    },
    {
      pullRequest: "that is merged",
      response: { state: "closed", mergedAt: "2026-10-19T12:01:00Z" },
      verified: [],
      reason: Option.some("PullRequestNotFound"),
    },
  ])(
    "verifies a detached HEAD's pull request ref read by number only if it's open from the Run's repository: $pullRequest",
    ({ response, verified, reason }) =>
      Effect.gen(function* () {
        const { facts, unverifiedHandoff } = yield* harvest(
          [`${HEAD}\trefs/pull/71/head`],
          NEVER_ASKED,
          [[PULL_71, Effect.succeed([jsonKey(pullResponse(71, HEAD, response))])]],
          { ...spec, requiresCi: true },
        );
        assert.deepStrictEqual(
          facts.flatMap((fact) => (fact._tag === "PullRequest" ? [fact.number] : [])),
          verified,
        );
        assert.deepStrictEqual(
          Option.map(unverifiedHandoff, ({ _tag }) => _tag),
          reason,
        );
      }),
  );

  it.effect("keeps the runner's error as the cause of a failed git read", () =>
    Effect.gen(function* () {
      const failure = CommandFailed.make({ message: "git exited with code 128" });
      const running = yield* Effect.forkChild(
        harvest([], NEVER_ASKED, [[LS_REMOTE, Effect.fail(failure)]], {
          ...spec,
          requiresCi: true,
        }),
      );
      // The two retries wait about 1 and 3 seconds, with jitter.
      yield* TestClock.adjust("5 seconds");
      const { unverifiedHandoff, infos } = yield* Fiber.join(running);
      assert(Option.isSome(unverifiedHandoff));
      assert(unverifiedHandoff.value._tag === "GitReadFailed");
      assert.strictEqual(unverifiedHandoff.value.cause, failure);
      assert.deepInclude(infos, [
        "Could not verify the pull request that CI waits on",
        {
          attemptId: spec.attemptId,
          repository: spec.repository,
          reason: "GitReadFailed",
          detail:
            "git couldn't read the checkout or origin: CommandFailed: git exited with code 128",
        },
      ]);
    }),
  );

  it.effect("repeats a verification that times out or can't read origin, and logs each read", () =>
    Effect.gen(function* () {
      const failure = CommandFailed.make({ message: "git exited with code 128" });
      const refs: Answer = Effect.succeed([`${HEAD}\trefs/pull/71/head`]);
      const reads = [Effect.never, Effect.fail(failure), Effect.delay(refs, "2 seconds")];
      const startedAt: Array<number> = [];
      const readOrigin: Answer = Effect.flatMap(Clock.currentTimeMillis, (now) => {
        startedAt.push(now);
        return reads.shift() ?? Effect.die("a fourth try");
      });
      const running = yield* Effect.forkChild(
        harvest(
          [],
          NEVER_ASKED,
          [
            [LS_REMOTE, readOrigin],
            [PULL_71, Effect.succeed([jsonKey(pullResponse(71, HEAD))])],
          ],
          { ...spec, requiresCi: true },
        ),
      );
      yield* TestClock.adjust("1 minute");
      const { facts, unverifiedHandoff, infos, warnings } = yield* Fiber.join(running);
      assert.isTrue(Option.isNone(unverifiedHandoff));
      assert.isTrue(facts.some((fact) => fact._tag === "PullRequest" && fact.number === 71));

      // The first try ends at its time limit and the second one at once. The waits after them are 1
      // and 3 seconds, with 20% jitter.
      const [first = 0, second = 0, third = 0] = startedAt;
      assert.closeTo(second - first - 30_000, 1000, 200);
      assert.closeTo(third - second, 3000, 600);

      const attempt = { attemptId: spec.attemptId, repository: spec.repository };
      const timed = "Ran a read that verifies the pull request that CI waits on";
      const read = (command: string, durationMs: number, outcome: string) => [
        timed,
        { ...attempt, command, durationMs, outcome },
      ];
      const checkout = [
        read("git rev-parse HEAD", 0, "succeeded"),
        read("git branch --show-current", 0, "succeeded"),
      ];
      assert.deepStrictEqual(
        infos.filter((logged) => Array.isArray(logged) && logged[0] === timed),
        [
          ...checkout,
          read(LS_REMOTE, 30_000, "interrupted"),
          ...checkout,
          read(LS_REMOTE, 0, "failed"),
          ...checkout,
          read(LS_REMOTE, 2000, "succeeded"),
          read(PULL_71, 0, "succeeded"),
        ],
      );
      assert.deepInclude(infos, [
        "Verified the pull request that CI waits on",
        { ...attempt, pullRequests: [71] },
      ]);
      assert.lengthOf(warnings, 2);
      for (const [index, reason] of ["VerificationTimedOut", "GitReadFailed"].entries()) {
        const warning = warnings[index] ?? "";
        assert.include(warning, "Could not verify the pull request that CI waits on; retrying");
        assert.include(warning, jsonKey({ reason }).slice(1, -1));
        assert.include(warning, jsonKey({ retry: index + 1 }).slice(1, -1));
      }
    }),
  );

  it.effect.each([
    { read: "a failed read", answer: Effect.fail(GH_FAILED), cause: "CommandFailed" },
    { read: "invalid output", answer: Effect.succeed(["invalid JSON"]), cause: "HarvestError" },
  ])("keeps the last error as the cause of $read of GitHub after retries", ({ answer, cause }) =>
    Effect.gen(function* () {
      const running = yield* Effect.forkChild(
        harvest([`${HEAD}\trefs/pull/71/head`], NEVER_ASKED, [[PULL_71, answer]], {
          ...spec,
          requiresCi: true,
        }),
      );
      // The two retries wait about 1 and 3 seconds, with jitter.
      yield* TestClock.adjust("5 seconds");
      const { unverifiedHandoff } = yield* Fiber.join(running);
      assert(Option.isSome(unverifiedHandoff));
      assert(unverifiedHandoff.value._tag === "GitHubReadFailed");
      const kept = unverifiedHandoff.value.cause;
      if (cause === "CommandFailed") {
        assert.strictEqual(kept, GH_FAILED);
      } else {
        assert(Schema.is(HarvestError)(kept));
        assert.strictEqual(kept.stage, "github");
      }
    }),
  );

  it.effect("keeps invalid git output as the cause of a failed verification", () =>
    Effect.gen(function* () {
      const running = yield* Effect.forkChild(
        harvest([], NEVER_ASKED, [["git rev-parse HEAD", Effect.succeed(["not a commit"])]], {
          ...spec,
          requiresCi: true,
        }),
      );
      yield* TestClock.adjust("5 seconds");
      const { unverifiedHandoff } = yield* Fiber.join(running);
      assert(Option.isSome(unverifiedHandoff));
      assert(unverifiedHandoff.value._tag === "GitReadFailed");
      const kept = unverifiedHandoff.value.cause;
      assert(Schema.is(HarvestError)(kept));
      assert.strictEqual(kept.stage, "git");
    }),
  );

  it.effect("finds a pushed final commit by its pull request ref once its branch is gone", () =>
    Effect.gen(function* () {
      const json2 = jsonKey([[]]);
      const { commands } = yield* harvest([`${HEAD}\trefs/pull/71/head`], Effect.succeed([json2]));
      assert.include(commands, PULL_REQUESTS);
    }),
  );

  it.effect("keeps the commits and warns when GitHub fails for a pushed final commit", () =>
    Effect.gen(function* () {
      const { facts, warnings } = yield* harvest(
        [`${HEAD}\trefs/heads/usine/fix`],
        Effect.fail(CommandFailed.make({ message: "gh exited with code 1" })),
      );
      assert.deepStrictEqual(
        facts.map((fact) => fact._tag),
        ["Commit"],
      );
      assert.strictEqual(warnings.length, 1);
      assert.include(warnings[0], "Pull request discovery failed");
    }),
  );

  it.effect(
    "records what the RunSpec's bot login wrote on its pull request since preparation",
    () =>
      Effect.gen(function* () {
        const conversation = "https://github.com/acme/demo/pull/71#issuecomment-11";
        const review = "https://github.com/acme/demo/pull/71#pullrequestreview-21";
        const reply = "https://github.com/acme/demo/pull/71#discussion_r31";
        const { facts, warnings } = yield* harvest(
          [],
          NEVER_ASKED,
          [
            [
              `gh api repos/acme/demo/issues/71/comments?since=${SINCE}&per_page=100 --paginate --slurp`,
              pages(
                {
                  html_url: conversation,
                  body: signed("Done."),
                  user: { login: BOT },
                  created_at: "2026-10-19T12:01:00Z",
                  updated_at: "2026-10-19T12:04:00Z",
                },
                {
                  html_url: "https://github.com/acme/demo/pull/71#issuecomment-12",
                  body: signed("Done."),
                  user: { login: "octocat" },
                  created_at: "2026-10-19T12:05:00Z",
                  updated_at: "2026-10-19T12:05:00Z",
                },
              ),
            ],
            [
              "gh api repos/acme/demo/pulls/71/reviews?per_page=100 --paginate --slurp",
              pages(
                {
                  id: 20,
                  html_url: "https://github.com/acme/demo/pull/71#pullrequestreview-20",
                  body: signed("Done."),
                  user: { login: BOT },
                  state: "COMMENTED",
                  submitted_at: "2026-10-18T09:00:00Z",
                },
                {
                  id: 21,
                  html_url: review,
                  body: signed("Done."),
                  user: { login: BOT },
                  state: "COMMENTED",
                  submitted_at: "2026-10-19T12:06:00Z",
                },
                {
                  id: 22,
                  html_url: "https://github.com/acme/demo/pull/71#pullrequestreview-22",
                  body: signed("Done."),
                  user: { login: BOT },
                  state: "PENDING",
                },
                {
                  id: 23,
                  html_url: "https://github.com/acme/demo/pull/71#pullrequestreview-23",
                  body: signed("Done."),
                  user: null,
                  state: "COMMENTED",
                  submitted_at: "2026-10-19T12:07:00Z",
                },
              ),
            ],
            [
              `gh api repos/acme/demo/pulls/71/comments?since=${SINCE}&per_page=100 --paginate --slurp`,
              pages(
                {
                  html_url: reply,
                  body: signed("Done."),
                  user: { login: BOT },
                  created_at: "2026-10-19T12:02:00Z",
                  updated_at: "2026-10-19T12:06:00Z",
                  pull_request_review_id: 21,
                },
                {
                  html_url: "https://github.com/acme/demo/pull/71#discussion_r32",
                  body: signed("Done."),
                  user: { login: BOT },
                  created_at: "2026-10-19T12:08:00Z",
                  updated_at: "2026-10-19T12:08:00Z",
                  pull_request_review_id: 22,
                },
              ),
            ],
          ],
          itemRun("pull/71"),
        );
        assert.deepStrictEqual(comments(facts), [
          ["issue-comment", conversation],
          ["review", review],
          ["review-comment", reply],
        ]);
        // A comment's time is its creation time, even if edited later; a review's is its submission time.
        assert.deepStrictEqual(
          facts.flatMap((fact) =>
            fact._tag === "Comment" ? [Option.map(fact.at, DateTime.formatIso)] : [],
          ),
          [
            Option.some("2026-10-19T12:01:00.000Z"),
            Option.some("2026-10-19T12:06:00.000Z"),
            Option.some("2026-10-19T12:02:00.000Z"),
          ],
        );
        assert.strictEqual(facts[0]?._tag, "Commit");
        assert.deepStrictEqual(warnings, []);
      }),
  );

  it.effect(
    "records only the comments and reviews that end with the Attempt's Agent's signature",
    () =>
      Effect.gen(function* () {
        const at = { created_at: "2026-10-19T12:01:00Z", updated_at: "2026-10-19T12:01:00Z" };
        const submitted = { state: "COMMENTED", submitted_at: "2026-10-19T12:01:00Z" };
        const url = (anchor: string) => `https://github.com/acme/demo/pull/71#${anchor}`;
        // Another Loop's Attempt on the same pull request writes as the same bot login.
        const reviewer = (text: string) => `${text}\n\n— usine agent: reviewer`;
        const { facts } = yield* harvest(
          [],
          NEVER_ASKED,
          [
            [
              `gh api repos/acme/demo/issues/71/comments?since=${SINCE}&per_page=100 --paginate --slurp`,
              pages(
                {
                  html_url: url("issuecomment-11"),
                  body: signed("Fixed."),
                  user: { login: BOT },
                  ...at,
                },
                {
                  html_url: url("issuecomment-12"),
                  body: reviewer("Found two issues."),
                  user: { login: BOT },
                  ...at,
                },
                { html_url: url("issuecomment-13"), body: "Fixed.", user: { login: BOT }, ...at },
                {
                  html_url: url("issuecomment-14"),
                  body: "— usine agent: developer\n\nwrote the above.",
                  user: { login: BOT },
                  ...at,
                },
              ),
            ],
            [
              "gh api repos/acme/demo/pulls/71/reviews?per_page=100 --paginate --slurp",
              pages(
                {
                  id: 21,
                  html_url: url("pullrequestreview-21"),
                  body: signed("Replied."),
                  user: { login: BOT },
                  ...submitted,
                },
                {
                  id: 22,
                  html_url: url("pullrequestreview-22"),
                  body: reviewer("Two findings."),
                  user: { login: BOT },
                  ...submitted,
                },
                {
                  id: 23,
                  html_url: url("pullrequestreview-23"),
                  body: "",
                  user: { login: BOT },
                  ...submitted,
                },
              ),
            ],
            [
              `gh api repos/acme/demo/pulls/71/comments?since=${SINCE}&per_page=100 --paginate --slurp`,
              pages(
                {
                  html_url: url("discussion_r31"),
                  body: signed("Renamed."),
                  user: { login: BOT },
                  pull_request_review_id: 21,
                  ...at,
                },
                {
                  html_url: url("discussion_r32"),
                  body: reviewer("P1: rename this."),
                  user: { login: BOT },
                  pull_request_review_id: 22,
                  ...at,
                },
              ),
            ],
          ],
          itemRun("pull/71"),
        );
        assert.deepStrictEqual(comments(facts), [
          ["issue-comment", url("issuecomment-11")],
          ["review", url("pullrequestreview-21")],
          ["review-comment", url("discussion_r31")],
        ]);
      }),
  );

  it.effect(
    "leaves out what the Agent's other Attempt on the Item could have posted while both were open",
    () =>
      Effect.gen(function* () {
        // Two Loops run the developer Agent on pull request 71: the fix Attempt from 12:00 to
        // 12:10 and the docs Attempt from 12:05.
        const fix = AttemptId.make("fix/implement/1");
        const docs = AttemptId.make("docs/implement/1");
        const fixWindow = window(fix, "2026-10-19T12:00:00.100Z");
        const docsWindow = window(docs, "2026-10-19T12:05:00.700Z");
        const url = (anchor: string) => `https://github.com/acme/demo/pull/71#${anchor}`;
        const posted = (anchor: string, at: string) => ({
          html_url: url(anchor),
          body: signed("Done."),
          user: { login: BOT },
          created_at: at,
          updated_at: at,
        });
        const conversation = pages(
          // Posted the day before, and edited at 12:07 while both were open.
          {
            ...posted("issuecomment-0", "2026-10-18T09:00:00Z"),
            updated_at: "2026-10-19T12:07:00Z",
          },
          posted("issuecomment-1", "2026-10-19T12:01:00Z"),
          posted("issuecomment-2", "2026-10-19T12:07:00Z"),
          posted("issuecomment-3", "2026-10-19T12:15:00Z"),
        );
        const reviews: readonly [string, Answer] = [
          "gh api repos/acme/demo/pulls/71/reviews?per_page=100 --paginate --slurp",
          pages(),
        ];
        const listed = (since: string): ReadonlyArray<readonly [string, Answer]> => [
          [
            `gh api repos/acme/demo/issues/71/comments?since=${since}&per_page=100 --paginate --slurp`,
            conversation,
          ],
          reviews,
          [
            `gh api repos/acme/demo/pulls/71/comments?since=${since}&per_page=100 --paginate --slurp`,
            pages(),
          ],
        ];

        const fixed = yield* harvest(
          [],
          NEVER_ASKED,
          listed(SINCE),
          { ...itemRun("pull/71"), attemptId: fix },
          Effect.succeed(singleAttemptRun(fixWindow, [docsWindow])),
        );
        const documented = yield* harvest(
          [],
          NEVER_ASKED,
          listed("2026-10-19T12:05:01Z"),
          {
            ...itemRun("pull/71"),
            attemptId: docs,
            preparedAt: Option.some(DateTime.makeUnsafe("2026-10-19T12:05:01.250Z")),
          },
          Effect.succeed(
            singleAttemptRun(docsWindow, [
              window(fix, "2026-10-19T12:00:00.100Z", "2026-10-19T12:10:00.000Z"),
            ]),
          ),
        );

        // The 12:07 comment is inside both windows, so neither Attempt records it. The comment
        // edited at 12:07 was created before both windows, so neither records it.
        assert.deepStrictEqual(comments(fixed.facts), [["issue-comment", url("issuecomment-1")]]);
        assert.deepStrictEqual(comments(documented.facts), [
          ["issue-comment", url("issuecomment-3")],
        ]);
        assert.deepInclude(fixed.infos, [
          "Left out a comment that another open Attempt of the Agent on the Item could have posted",
          {
            attemptId: fix,
            overlapping: [docs],
            comment: url("issuecomment-2"),
            kind: "issue-comment",
          },
        ]);
        assert.deepInclude(documented.infos, [
          "Left out a comment that another open Attempt of the Agent on the Item could have posted",
          {
            attemptId: docs,
            overlapping: [fix],
            comment: url("issuecomment-2"),
            kind: "issue-comment",
          },
        ]);
      }),
  );

  it.effect(
    "reads the windows once GitHub has listed the comments, so an Attempt that started during the harvest counts",
    () =>
      Effect.gen(function* () {
        // The docs Attempt starts on pull request 71 during the fix Attempt's harvest and posts
        // before GitHub responds.
        const docs = window(AttemptId.make("docs/implement/1"), "2026-10-19T12:10:01Z");
        const open: Array<AttemptWindow> = [];
        const comment = "https://github.com/acme/demo/pull/71#issuecomment-5";
        const { facts, infos } = yield* harvest(
          [],
          NEVER_ASKED,
          [
            [
              `gh api repos/acme/demo/issues/71/comments?since=${SINCE}&per_page=100 --paginate --slurp`,
              Effect.sync(() => void open.push(docs)).pipe(
                Effect.andThen(
                  pages({
                    html_url: comment,
                    body: signed("Done."),
                    user: { login: BOT },
                    created_at: "2026-10-19T12:10:03Z",
                    updated_at: "2026-10-19T12:10:03Z",
                  }),
                ),
              ),
            ],
            ["gh api repos/acme/demo/pulls/71/reviews?per_page=100 --paginate --slurp", pages()],
            [
              `gh api repos/acme/demo/pulls/71/comments?since=${SINCE}&per_page=100 --paginate --slurp`,
              pages(),
            ],
          ],
          itemRun("pull/71"),
          Effect.sync(() => singleAttemptRun(ownWindow, [...open])),
        );
        assert.deepStrictEqual(comments(facts), []);
        assert.deepInclude(infos, [
          "Left out a comment that another open Attempt of the Agent on the Item could have posted",
          {
            attemptId: spec.attemptId,
            overlapping: [docs.attemptId],
            comment,
            kind: "issue-comment",
          },
        ]);
      }),
  );

  it.effect(
    "records no comment posted after a canceled Attempt's window ended, though no window overlaps it",
    () =>
      Effect.gen(function* () {
        // The operator cancels the fix Attempt at 12:10; the orchestrator ends its window, then
        // stops its executor, which harvests. The docs Attempt starts at 12:10:02, after that
        // window ended, and posts at 12:10:03.
        const canceled = window(spec.attemptId, "2026-10-19T12:00:00.100Z", "2026-10-19T12:10:00Z");
        const own = (anchor: string, at: string) => ({
          html_url: `https://github.com/acme/demo/pull/71#${anchor}`,
          body: signed("Done."),
          user: { login: BOT },
          created_at: at,
          updated_at: at,
        });
        const answers = new Map<string, Answer>([
          [
            `gh api repos/acme/demo/issues/71/comments?since=${SINCE}&per_page=100 --paginate --slurp`,
            pages(
              own("issuecomment-1", "2026-10-19T12:09:59Z"),
              // Posted in the second the window ended; GitHub timestamps can't distinguish it.
              own("issuecomment-2", "2026-10-19T12:10:00Z"),
              own("issuecomment-3", "2026-10-19T12:10:03Z"),
            ),
          ],
          [
            "gh api repos/acme/demo/pulls/71/reviews?per_page=100 --paginate --slurp",
            pages({
              id: 9,
              html_url: "https://github.com/acme/demo/pull/71#pullrequestreview-9",
              body: signed("Approved."),
              user: { login: BOT },
              state: "COMMENTED",
              submitted_at: "2026-10-19T12:10:03Z",
            }),
          ],
          [
            `gh api repos/acme/demo/pulls/71/comments?since=${SINCE}&per_page=100 --paginate --slurp`,
            pages(),
          ],
        ]);
        const infos: Array<unknown> = [];
        const posted = yield* harvestPostedComments(
          itemRun("pull/71"),
          (command, args) =>
            answers.get([command, ...args].join(" ")) ?? Effect.die("unexpected command"),
          Effect.succeed(singleAttemptRun(canceled, [])),
        ).pipe(
          Effect.provide(
            Logger.layer([
              Logger.make(({ logLevel, message }) => {
                if (logLevel === "Info") infos.push(message);
              }),
            ]),
          ),
        );
        assert.deepStrictEqual(
          posted.map(({ kind, url }) => [kind, url.href]),
          [
            ["issue-comment", "https://github.com/acme/demo/pull/71#issuecomment-1"],
            ["issue-comment", "https://github.com/acme/demo/pull/71#issuecomment-2"],
          ],
        );
        assert.deepInclude(infos, [
          "Left out a comment posted outside the Attempt's own window on the Item",
          {
            attemptId: spec.attemptId,
            window: "2026-10-19T12:00:00.100Z/2026-10-19T12:10:00.000Z",
            postedAt: "2026-10-19T12:10:03.000Z",
            comment: "https://github.com/acme/demo/pull/71#issuecomment-3",
            kind: "issue-comment",
          },
        ]);
        assert(
          infos.some(
            (message) =>
              Array.isArray(message) &&
              message[0] === "Collected the comments and reviews the Attempt posted on its Item" &&
              message[1].outside === 2 &&
              message[1].ambiguous === 0,
          ),
        );
      }),
  );

  it.effect(
    "fails a finished Attempt's harvest, and records no comment of an unsuccessful one, when the windows cannot be read",
    () =>
      Effect.gen(function* () {
        const listed: ReadonlyArray<readonly [string, Answer]> = [
          [
            ISSUE_COMMENTS,
            pages({
              html_url: "https://github.com/acme/demo/issues/12#issuecomment-44",
              body: signed("Done."),
              user: { login: BOT },
              created_at: "2026-10-19T12:01:00Z",
              updated_at: "2026-10-19T12:01:00Z",
            }),
          ],
        ];
        const unread = Effect.fail(
          CommandFailed.make({ message: "the run tables are unavailable" }),
        );
        const error = yield* harvest([], NEVER_ASKED, listed, itemRun("issues/12"), unread).pipe(
          Effect.flip,
        );
        assert(error._tag === "HarvestError" && error.stage === "windows");

        const answers = new Map(listed);
        const posted = yield* harvestPostedComments(
          itemRun("issues/12"),
          (command, args) =>
            answers.get([command, ...args].join(" ")) ?? Effect.die("unexpected command"),
          unread,
        );
        assert.deepStrictEqual(posted, []);
      }),
  );

  it.effect(
    "matches the login GitHub reports for the Attempt's credential when the RunSpec names none",
    () =>
      Effect.gen(function* () {
        const integration = "exe-dev-github-integration[bot]";
        const comment = "https://github.com/acme/demo/issues/12#issuecomment-42";
        const json3 = jsonKey({
          data: { viewer: { login: integration } },
        });
        const { facts, commands } = yield* harvest(
          [],
          NEVER_ASKED,
          [
            [VIEWER, Effect.succeed([json3])],
            [
              ISSUE_COMMENTS,
              pages(
                {
                  html_url: comment,
                  body: signed("Done."),
                  user: { login: integration },
                  created_at: SINCE,
                  updated_at: SINCE,
                },
                {
                  html_url: "https://github.com/acme/demo/issues/12#issuecomment-43",
                  body: signed("Done."),
                  user: { login: BOT },
                  created_at: SINCE,
                  updated_at: SINCE,
                },
              ),
            ],
          ],
          { ...itemRun("issues/12"), botLogin: Option.none() },
        );
        assert.include(commands, VIEWER);
        assert.deepStrictEqual(comments(facts), [["issue-comment", comment]]);
      }),
  );

  it.effect(
    "keeps the signed comments of the operator's login with a personal identity, and leaves out the operator's own",
    () =>
      Effect.gen(function* () {
        const signedComment = "https://github.com/acme/demo/issues/12#issuecomment-50";
        const comment = (url: string, body: string) => ({
          html_url: url,
          body,
          user: { login: "octocat" },
          created_at: "2026-10-19T12:01:00Z",
          updated_at: "2026-10-19T12:01:00Z",
        });
        const { facts, commands } = yield* harvest(
          [],
          NEVER_ASKED,
          [
            [
              ISSUE_COMMENTS,
              pages(
                comment(signedComment, signed("Done.")),
                comment("https://github.com/acme/demo/issues/12#issuecomment-51", "I'll check."),
              ),
            ],
          ],
          { ...itemRun("issues/12"), botLogin: Option.some(OperatorLogin.make("octocat")) },
        );
        assert.notInclude(commands, VIEWER);
        assert.deepStrictEqual(comments(facts), [["issue-comment", signedComment]]);
      }),
  );

  it.effect(
    "asks GitHub nothing about comments for a Run without an Item or a preparation time",
    () =>
      Effect.gen(function* () {
        for (const harvested of [spec, { ...itemRun("pull/71"), preparedAt: Option.none() }]) {
          const { facts, commands } = yield* harvest([], NEVER_ASKED, [], harvested);
          assert.deepStrictEqual(
            facts.map((fact) => fact._tag),
            ["Commit"],
          );
          assert.isFalse(commands.some((command) => command.startsWith("gh ")));
        }
      }),
  );

  it.effect("keeps the commits and warns when comment discovery fails", () =>
    Effect.gen(function* () {
      const { facts, warnings } = yield* harvest(
        [],
        NEVER_ASKED,
        [[ISSUE_COMMENTS, Effect.fail(CommandFailed.make({ message: "gh exited with code 1" }))]],
        itemRun("issues/12"),
      );
      assert.deepStrictEqual(
        facts.map((fact) => fact._tag),
        ["Commit"],
      );
      assert.strictEqual(warnings.length, 1);
      assert.include(warnings[0], "Comment discovery failed");
    }),
  );
  it.effect("skips comments on a source issue outside the checkout repository", () =>
    Effect.gen(function* () {
      const result = yield* harvest([], NEVER_ASKED, [], {
        ...spec,
        payload: { number: 12, url: "https://github.com/acme/other/issues/12" },
      });
      assert.deepStrictEqual(
        result.commands.filter((command) => command.startsWith("gh")),
        [],
      );
      assert.include(
        jsonKey(result.infos),
        "Skipping comments on an item outside the work repository",
      );
    }),
  );
});
