import { IssueNumber } from "../src/issue.ts";
import { reportedIssues } from "../src/loop.ts";
import { jsonKey } from "../src/json-key.ts";
import { assert, describe, it } from "@effect/vitest";
import { DateTime, Effect, Fiber, Logger, Option, Schema } from "effect";
import { TestClock } from "effect/testing";
import { Agent, AgentName, AgentPersona } from "../src/agent/agent.ts";
import { Harness, BrainSpec, ModelId } from "../src/agent/brain.ts";
import { AttemptId, AttemptWindow, AttemptWindows } from "../src/attempt/attempt.ts";
import { CommitSha, RepositoryName, RepositoryRevision } from "../src/repository.ts";
import {
  type AttemptWindowsRead,
  HarvestError,
  type HarvestSpec,
  harvestFacts,
  harvestPostedComments,
} from "../src/step/harvest.ts";
import type { StepResultFact } from "../src/step/result.ts";
import { OperatorLogin } from "../src/operator.ts";
import { BotLogin } from "../src/worker.ts";

const BASE = CommitSha.make("a".repeat(40));
const HEAD = CommitSha.make("b".repeat(40));
const OTHER = CommitSha.make("c".repeat(40));

const spec: HarvestSpec = {
  attemptId: AttemptId.make("run_execute_1"),
  repository: RepositoryName.make("acme/demo"),
  revision: RepositoryRevision.make("main"),
  baseCommit: BASE,
  payload: { tick: { scheduledAt: "2026-10-19T12:00:00Z" } },
  preparedAt: Option.some(DateTime.makeUnsafe("2026-10-19T12:00:00.250Z")),
  botLogin: Option.some(BotLogin.make("usine-test[bot]")),
  agent: Agent.make({
    name: AgentName.make("developer"),
    brain: BrainSpec.make({
      harness: Harness.make("claude"),
      model: ModelId.make("claude-sonnet-4-6"),
      effort: "high",
    }),
    persona: AgentPersona.make("Implement the issue."),
  }),
  requiresCi: false,
};

class CommandFailed extends Schema.TaggedError<CommandFailed, { readonly Brand: unique symbol }>()(
  "CommandFailed",
  {
    message: Schema.String,
  },
) {}

/** Returns an Attempt window that is open if `endedAt` is `null`. */
const window = (attemptId: AttemptId, startedAt: string, endedAt: string | null = null) =>
  AttemptWindow.make({
    attemptId,
    startedAt: DateTime.makeUnsafe(startedAt),
    endedAt: Option.fromNullOr(endedAt).pipe(Option.map(DateTime.makeUnsafe)),
  });

/** The windows of `spec`'s Attempt, open since 12:00:00.100, with no overlapping Attempt. */
const ALONE = AttemptWindows.make({
  own: Option.some(window(spec.attemptId, "2026-10-19T12:00:00.100Z")),
  overlapping: [],
});

type Answer = Effect.Effect<ReadonlyArray<string>, CommandFailed>;

const PULL_REQUESTS = `gh api repos/acme/demo/commits/${HEAD}/pulls?per_page=100 --paginate --slurp`;

/**
 * Runs `harvestFacts` against scripted `git` and `gh` output. Returns the facts, the commands
 * run, the warning-or-higher log lines, and the info log messages.
 */
const harvest = (
  remoteRefs: ReadonlyArray<string>,
  pullRequests: Answer,
  github: ReadonlyArray<readonly [string, Answer]> = [],
  harvested: HarvestSpec = spec,
  windows: AttemptWindowsRead<CommandFailed> = Effect.succeed(ALONE),
  report = "",
) => {
  const commands: Array<string> = [];
  const warnings: Array<string> = [];
  const infos: Array<unknown> = [];
  const answers = new Map<string, Answer>([
    [`git log --reverse --format=%H %s ${BASE}..HEAD`, Effect.succeed([`${HEAD} Fix the issue`])],
    ["git rev-parse HEAD", Effect.succeed([HEAD])],
    ["git branch --show-current", Effect.succeed([])],
    ["git ls-remote origin refs/heads/* refs/pull/*/head", Effect.succeed(remoteRefs)],
    [PULL_REQUESTS, pullRequests],
    ...github,
  ]);
  return harvestFacts(
    harvested,
    (command, args) =>
      Effect.suspend(() => {
        const line = [command, ...args].join(" ");
        commands.push(line);
        return answers.get(line) ?? Effect.die(`unexpected command ${line}`);
      }),
    windows,
    reportedIssues(report),
  ).pipe(
    Effect.map(({ facts, unverifiedHandoff, unverifiedIssues }) => ({
      unverifiedIssues,
      facts,
      unverifiedHandoff,
      commands,
      warnings,
      infos,
    })),
    Effect.provide(
      Logger.layer([
        Logger.make(({ logLevel, message }) => {
          if (logLevel === "Warn" || logLevel === "Error") warnings.push(jsonKey(message));
          if (logLevel === "Info") infos.push(message);
        }),
      ]),
    ),
  );
};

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
const NEVER_ASKED: Answer = Effect.die("the final commit was never pushed");
const BOT = "usine-test[bot]";
const SINCE = "2026-10-19T12:00:00Z";
const VIEWER = "gh api graphql -f query=query { viewer { login } }";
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
      const { unverifiedHandoff } = yield* harvest(
        [],
        NEVER_ASKED,
        [[LS_REMOTE, Effect.fail(failure)]],
        { ...spec, requiresCi: true },
      );
      assert(Option.isSome(unverifiedHandoff));
      assert(unverifiedHandoff.value._tag === "GitReadFailed");
      assert.strictEqual(unverifiedHandoff.value.cause, failure);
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
          Effect.succeed(
            AttemptWindows.make({ own: Option.some(fixWindow), overlapping: [docsWindow] }),
          ),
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
            AttemptWindows.make({
              own: Option.some(docsWindow),
              overlapping: [window(fix, "2026-10-19T12:00:00.100Z", "2026-10-19T12:10:00.000Z")],
            }),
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
          Effect.sync(() => AttemptWindows.make({ own: ALONE.own, overlapping: [...open] })),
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
          Effect.succeed(AttemptWindows.make({ own: Option.some(canceled), overlapping: [] })),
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
});

describe("issues reported by the attempt", () => {
  const created = {
    number: 7,
    title: "Unexpected timeout",
    html_url: "https://github.com/acme/demo/issues/7",
    created_at: "2026-10-19T12:01:00Z",
    user: { login: BOT },
  };
  const path = "gh api repos/acme/demo/issues/7";
  const issue = (fields: Schema.JsonObject) => Effect.succeed([jsonKey({ ...created, ...fields })]);
  const verify = (answer: Answer, report = "[usine:issue 7]") =>
    harvest([], NEVER_ASKED, [[path, answer]], spec, Effect.succeed(ALONE), report);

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

  it.effect("rejects a creation time shared with another attempt of this agent", () =>
    Effect.gen(function* () {
      const windows = AttemptWindows.make({
        own: ALONE.own,
        overlapping: [window(AttemptId.make("other"), "2026-10-19T12:00:30Z")],
      });
      const result = yield* harvest(
        [],
        NEVER_ASKED,
        [[path, issue({})]],
        spec,
        Effect.succeed(windows),
        "[usine:issue 7]",
      );
      assert.deepStrictEqual(result.unverifiedIssues, [
        { number: IssueNumber.make(7), check: "OutsideWindows" },
      ]);
      assert.deepStrictEqual(result.facts, []);
    }),
  );

  it.effect("propagates a failed attempt window read during verification", () =>
    Effect.gen(function* () {
      const error = CommandFailed.make({ message: "store offline" });
      const failure = yield* harvest(
        [],
        NEVER_ASKED,
        [[path, issue({})]],
        spec,
        Effect.fail(error),
        "[usine:issue 7]",
      ).pipe(Effect.flip);
      assert.strictEqual(failure, error);
    }),
  );

  it.effect("gives each issue its own timeout and identifies only the slow read", () =>
    Effect.gen(function* () {
      const running = yield* harvest(
        [],
        NEVER_ASKED,
        [
          [path, issue({}).pipe(Effect.delay("6 seconds"))],
          [
            "gh api repos/acme/demo/issues/8",
            issue({ number: 8, html_url: "https://github.com/acme/demo/issues/8" }).pipe(
              Effect.delay("6 seconds"),
            ),
          ],
          [
            "gh api repos/acme/demo/issues/9",
            issue({ number: 9, html_url: "https://github.com/acme/demo/issues/9" }).pipe(
              Effect.delay("11 seconds"),
            ),
          ],
        ],
        spec,
        Effect.succeed(ALONE),
        "[usine:issue 7]\n[usine:issue 8]\n[usine:issue 9]",
      ).pipe(Effect.forkChild);
      yield* TestClock.adjust("24 seconds");
      const result = yield* Fiber.join(running);
      assert.deepStrictEqual(result.unverifiedIssues, [
        { number: IssueNumber.make(9), check: "ReadFailed" },
      ]);
      assert.deepStrictEqual(result.facts, []);
    }),
  );

  it.effect("reads only named issues, ignoring duplicates and fenced markers", () =>
    Effect.gen(function* () {
      const report =
        "[usine:outcome done]\n[usine:issue 7]\n [usine:issue 7] \n```text\n[usine:issue 8]\n```\n~~~\n[usine:issue 9]\n~~~";
      const { facts, commands, unverifiedIssues } = yield* verify(issue({}), report);
      assert.deepStrictEqual(
        commands.filter((command) => command.startsWith("gh")),
        [path],
      );
      assert.deepStrictEqual(unverifiedIssues, []);
      const opened = facts.filter((fact) => fact._tag === "Issue");
      assert.strictEqual(opened.length, 1);
      assert.strictEqual(opened[0]?.number, 7);
      assert.strictEqual(opened[0]?.title, created.title);
    }),
  );

  for (const [check, answer, reason] of [
    ["OutsideWindows", issue({ created_at: "2026-10-18T12:01:00Z" })],
    ["OtherAuthor", issue({ user: { login: "octocat" } })],
    ["IsPullRequest", issue({ pull_request: {} })],
    ["NotFound", Effect.fail(CommandFailed.make({ message: "HTTP 404" })), "a missing issue"],
    [
      "NotFound",
      issue({ html_url: "https://github.com/acme/other/issues/7" }),
      "a transferred issue",
    ],
    ["NotFound", issue({ number: 8 }), "a different issue number"],
  ] as const)
    it.effect(`rejects ${reason ?? check}`, () =>
      Effect.gen(function* () {
        const result = yield* verify(answer);
        assert.deepStrictEqual(result.unverifiedIssues, [{ number: IssueNumber.make(7), check }]);
        assert.deepStrictEqual(result.facts, []);
      }),
    );

  it.effect("discards verified facts when another marker is malformed", () =>
    Effect.gen(function* () {
      const result = yield* verify(issue({}), "[usine:issue 7]\n[usine:issue abc]");
      assert.deepStrictEqual(result.facts, []);
      assert.deepStrictEqual(result.unverifiedIssues, [
        { line: "[usine:issue abc]", check: "Malformed" },
      ]);
    }),
  );

  it.effect("returns ReadFailed after the issue reads exhaust their retries", () =>
    Effect.gen(function* () {
      const unavailable = Effect.fail(CommandFailed.make({ message: "HTTP 500" }));
      const running = yield* verify(unavailable).pipe(Effect.forkChild);
      yield* TestClock.adjust("5 seconds");
      const result = yield* Fiber.join(running);
      assert.deepStrictEqual(result.unverifiedIssues, [
        { number: IssueNumber.make(7), check: "ReadFailed" },
      ]);
      assert.deepStrictEqual(result.facts, []);
      assert.strictEqual(result.commands.filter((cmd) => cmd === path).length, 3);
    }),
  );
});
