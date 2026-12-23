import { assert, it } from "@effect/vitest";
import { AttemptWindow, AttemptWindows } from "@usine/core/attempt";
import { CiPolicy } from "@usine/core/ci";
import { Event } from "@usine/core/event";
import { IssueNumber } from "@usine/core/item";
import { jsonKey } from "@usine/core/json-key";
import { reportedIssues, LoopName } from "@usine/core/loop";
import { CommitSha, RepositoryRevision } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { harvestFacts } from "@usine/core/step/harvest";
import { StepResult } from "@usine/core/step/result";
import { BotLogin, WorkerName } from "@usine/core/worker";
import { DateTime, Effect, Fiber, Logger, Option, Result, Schema } from "effect";
import { TestClock } from "effect/testing";
import { Submission } from "../src/engine/submission.ts";
import type { StepExecution } from "../src/step-executor.ts";
import { RunStore } from "../src/store/store.ts";
import { withRunStore } from "./store/support.ts";
import { submission } from "./support.ts";
import { noGreenLabels } from "./store/fixtures.ts";

class GhFailed extends Schema.TaggedError<GhFailed, { readonly Brand: unique symbol }>()(
  "GhFailed",
  { message: Schema.String },
) {}

class GitFailed extends Schema.TaggedError<GitFailed, { readonly Brand: unique symbol }>()(
  "GitFailed",
  { message: Schema.String },
) {}

type Answer = Effect.Effect<ReadonlyArray<string>, GhFailed | GitFailed>;

const BASE = CommitSha.make("0".repeat(40));
const HEAD = CommitSha.make("a".repeat(40));
const OTHER = CommitSha.make("c".repeat(40));
const BRANCH = "usine/fix";
const LS_REMOTE = "git ls-remote origin refs/heads/* refs/pull/*/head";
const PULL_REQUEST = "gh api repos/basaltbytes/usine/pulls/815";
const BRANCH_PULL_REQUESTS =
  "gh api repos/basaltbytes/usine/pulls?head=basaltbytes:usine%2Ffix&state=open&per_page=100";
const INDEX = `gh api repos/basaltbytes/usine/commits/${HEAD}/pulls?per_page=100 --paginate --slurp`;
const URL_815 = "https://github.com/basaltbytes/usine/pull/815";

const policy = CiPolicy.make({ fixLoop: LoopName.make("fix"), timeoutSeconds: 3600 });

/** A report that ends as earlier versions asked, with a handoff that names `head` and labels. */
const handoff = (head: CommitSha) =>
  `[usine:awaiting-ci]\n${jsonKey({ pull_request: 815, head, fix_loop: "fix", timeout_seconds: 3600, on_green: [{ item: 815, add: ["ready-for-review"], remove: [] }] })}`;

const OWN = { id: 1, full_name: "basaltbytes/usine" };
const FORK = { id: 2, full_name: "someone/usine" };

interface PullRequestFixture {
  readonly number?: number;
  readonly url?: string;
  readonly head: CommitSha;
  readonly branch?: string;
  readonly repository?: { readonly id: number; readonly full_name: string };
}

/** GitHub's REST response for an open pull request into the repository with ID 1, #815 by default. */
const pullResponse = ({
  number = 815,
  url = URL_815,
  head,
  branch = BRANCH,
  repository = OWN,
}: PullRequestFixture) => ({
  number,
  html_url: url,
  state: "open",
  merged_at: null,
  head: { sha: head, ref: branch, repo: repository },
  base: { repo: { id: 1 } },
});

/** GitHub's open pull request 815 of the repository with ID 1, with a head that lags at `BASE` by default. */
const pullRequest = (
  branch: string,
  repository: { readonly id: number; readonly full_name: string },
  head: CommitSha = BASE,
): Answer => Effect.succeed([jsonKey(pullResponse({ head, branch, repository }))]);

const ghFailed: Answer = Effect.fail(GhFailed.make({ message: "gh: Bad Gateway (HTTP 502)" }));
const branchAt = (commit: CommitSha) => `${commit}\trefs/heads/${BRANCH}`;
const PULL_REF = `${HEAD}\trefs/pull/815/head`;

interface Checkout {
  readonly head?: CommitSha;
  /** The checkout's branch, or `""` if HEAD is detached. */
  readonly branch: string;
  /** The `git ls-remote origin` lines or read effect. */
  readonly origin: ReadonlyArray<string> | Answer;
  /** The answers to each `gh` command, one per try; the last one repeats. */
  readonly github: ReadonlyArray<readonly [string, ReadonlyArray<Answer>]>;
}

/** Returns a runner that answers `git` and `gh` from `checkout` and records each command. */
const scripted = (checkout: Checkout, commands: Array<string>) => {
  const head = checkout.head ?? HEAD;
  const answers = new Map<string, ReadonlyArray<Answer>>([
    [
      `git log --reverse --format=%H %s ${BASE}..HEAD`,
      [Effect.succeed(head === BASE ? [] : [`${head} Fix it`])],
    ],
    ["git rev-parse HEAD", [Effect.succeed([head])]],
    [
      "git branch --show-current",
      [Effect.succeed(checkout.branch === "" ? [] : [checkout.branch])],
    ],
    [
      LS_REMOTE,
      [Effect.isEffect(checkout.origin) ? checkout.origin : Effect.succeed(checkout.origin)],
    ],
    ...checkout.github,
  ]);
  return (command: "git" | "gh", args: ReadonlyArray<string>): Answer =>
    Effect.suspend(() => {
      const line = [command, ...args].join(" ");
      const tries = commands.filter((run) => run === line).length;
      commands.push(line);
      const answer = answers.get(line);
      return answer === undefined
        ? Effect.die(`unexpected command ${line}`)
        : (answer[Math.min(tries, answer.length - 1)] ?? Effect.die(`no answer for ${line}`));
    });
};

/** Runs `effect` on a test clock advanced past three 30-second verifications and their backoff. */
const onTestClock = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const running = yield* Effect.forkChild(effect);
    yield* TestClock.adjust("2 minutes");
    return yield* Fiber.join(running);
  }).pipe(Effect.provide(TestClock.layer()));

/**
 * Harvests the scripted `checkout` for a CI-requiring Run's first Attempt, as an executor does
 * after the parent reports `message`, and finishes the Attempt with the result.
 */
const finishHarvested = (
  message: string,
  checkout: Checkout,
  revision = RepositoryRevision.make("revision-1"),
) =>
  withRunStore(
    Effect.gen(function* () {
      const store = yield* RunStore;
      const runId = RunId.make("unverified-handoff");
      const submitted = submission({ number: 1 });
      yield* store.recordAndClaim(
        Submission.make({
          ...submitted,
          event: Event.make({
            ...submitted.event,
            payload: { number: 1, url: "https://github.com/basaltbytes/usine/issues/1" },
          }),
          revision,
          ciPolicy: Option.some(policy),
        }),
        runId,
      );
      const started = yield* store.beginAttempt(
        runId,
        WorkerName.make("local"),
        "local",
        Option.none(),
      );
      assert(started._tag === "AttemptStarted");
      const execution: StepExecution = started.execution;
      const own = AttemptWindow.make({
        attemptId: execution.attempt.id,
        startedAt: DateTime.makeUnsafe(0),
        endedAt: Option.none(),
      });
      const commands: Array<string> = [];
      const infos: Array<unknown> = [];
      const warnings: Array<unknown> = [];
      const recordLogs = Logger.layer([
        Logger.make(({ logLevel, message: logged }) => {
          if (logLevel === "Info") infos.push(logged);
          if (logLevel === "Warn") warnings.push(logged);
        }),
      ]);
      const harvest = yield* onTestClock(
        harvestFacts(
          {
            attemptId: execution.attempt.id,
            repository: execution.repository,
            revision: execution.revision,
            baseCommit: BASE,
            payload: execution.event.payload,
            preparedAt: Option.none(),
            botLogin: Option.some(BotLogin.make("usine-test[bot]")),
            agent: execution.agent,
            requiresCi: execution.requiresCi,
          },
          scripted(checkout, commands),
          Effect.succeed(
            AttemptWindows.make({
              own: Option.some(own),
              overlapping: [],
              run: { attempts: [own], overlapping: [] },
            }),
          ),
          reportedIssues(message),
        ),
      ).pipe(Effect.provide(recordLogs));
      const decision = yield* store
        .finishAttempt(
          execution.attempt,
          Result.succeed(StepResult.make({ message, ...harvest })),
          "UnlessUnmatched",
          noGreenLabels,
        )
        .pipe(Effect.provide(recordLogs));
      const snapshot = yield* store.snapshot(runId);
      const failure = Option.flatMap(snapshot.attempts[0]?.outcome ?? Option.none(), (outcome) =>
        outcome._tag === "Failed" ? Option.some(outcome.failure) : Option.none(),
      );
      return {
        execution,
        decision,
        failure,
        attemptResult: snapshot.attempts[0]?.result ?? Option.none(),
        stepResult: snapshot.step.result,
        commands,
        infos,
        warnings,
        state: snapshot.run.state,
      };
    }),
  );

/** Returns the logged messages whose text is `text`. */
const logsOf = (logs: ReadonlyArray<unknown>, text: string) =>
  logs.filter((logged) => Array.isArray(logged) && logged[0] === text);

const RETRYING = "Could not verify the pull request that CI waits on; retrying";
const SKIPPED_RETRY =
  "Skipping automatic retry because the agent finished and only the verification of its pull request failed";

const tries = (commands: ReadonlyArray<string>, command: string) =>
  commands.filter((run) => run === command).length;

/**
 * Asserts that the failed Attempt keeps the report "Finished the change." and the commit `HEAD`,
 * which the operator reads to decide whether to run the agent again, and that the step has no result.
 */
const assertReportKept = ({
  attemptResult,
  stepResult,
}: {
  readonly attemptResult: Option.Option<StepResult>;
  readonly stepResult: Option.Option<StepResult>;
}) => {
  assert(Option.isSome(attemptResult));
  assert.strictEqual(attemptResult.value.message, "Finished the change.");
  assert.deepStrictEqual(
    attemptResult.value.facts.map((fact) => (fact._tag === "Commit" ? fact.sha : fact)),
    [HEAD],
  );
  assert.isTrue(Option.isNone(stepResult));
};

it.live("a failed CI handoff read cannot retry an attempt that opened an issue", () =>
  Effect.gen(function* () {
    const finished = yield* finishHarvested("[usine:issue 7]", {
      branch: BRANCH,
      origin: Effect.fail(GitFailed.make({ message: "git: Could not resolve host" })),
      github: [
        [
          "gh api repos/basaltbytes/usine/issues/7",
          [
            Effect.succeed([
              jsonKey({
                number: 7,
                html_url: "https://github.com/basaltbytes/usine/issues/7",
                title: "Follow up",
                created_at: "2026-10-19T12:01:00Z",
                user: { login: "usine-test[bot]" },
              }),
            ]),
          ],
        ],
      ],
    });
    assert.strictEqual(finished.decision._tag, "RunFailed");
    assert(Option.isSome(finished.failure));
    assert(finished.failure.value._tag === "InfraFailure");
    assert.deepStrictEqual(
      finished.failure.value.reportedIssues,
      Option.some([IssueNumber.make(7)]),
    );
    assert.include(finished.failure.value.message, "Could not resolve host");
    assert.include(finished.failure.value.message, "#7");
  }),
);

it.live("a plain success keeps its report for the operator when no try can read origin", () =>
  Effect.gen(function* () {
    const finished = yield* finishHarvested("Finished the change.", {
      branch: BRANCH,
      origin: Effect.fail(GitFailed.make({ message: "git: Could not resolve host" })),
      github: [],
    });
    assert.strictEqual(tries(finished.commands, LS_REMOTE), 3);
    assert.strictEqual(finished.decision._tag, "RunFailed");
    assert(Option.isSome(finished.failure));
    assert.strictEqual(finished.failure.value._tag, "InfraFailure");
    assert.strictEqual(
      finished.failure.value.message,
      "CI can't wait on the pushed pull request: git couldn't read the checkout or origin: GitFailed: git: Could not resolve host",
    );
    assert.lengthOf(logsOf(finished.infos, SKIPPED_RETRY), 1);
    assertReportKept(finished);
  }),
);

it.live(
  "an unchanged detached checkout fails instead of waiting on an unrelated pull request",
  () =>
    Effect.gen(function* () {
      const finished = yield* finishHarvested("No changes needed.", {
        head: BASE,
        branch: "",
        origin: [`${BASE}\trefs/heads/revision-1`],
        github: [
          [
            "gh api repos/basaltbytes/usine/pulls?head=basaltbytes:revision-1&state=open&per_page=100",
            [
              Effect.succeed([
                jsonKey([
                  pullResponse({
                    number: 900,
                    url: "https://github.com/basaltbytes/usine/pull/900",
                    head: BASE,
                    branch: "revision-1",
                  }),
                ]),
              ]),
            ],
          ],
        ],
      });
      assert.strictEqual(finished.decision._tag, "RunFailed");
      assert(Option.isSome(finished.failure));
      assert.strictEqual(finished.failure.value._tag, "AgentFailure");
      assert.strictEqual(
        finished.failure.value.message,
        `CI can't wait on the pushed pull request: no open pull request has the checkout's HEAD ${BASE} as its head`,
      );
      assert.isFalse(finished.commands.some((command) => command.startsWith("gh ")));
    }),
);

it.live(
  "an unchanged checkout at a fixed commit revision with detached HEAD still waits on its pull request's CI",
  () =>
    Effect.gen(function* () {
      const revision = RepositoryRevision.make(BASE);
      const finished = yield* finishHarvested(
        "No changes needed.",
        {
          head: BASE,
          branch: "",
          origin: [branchAt(BASE)],
          github: [
            [BRANCH_PULL_REQUESTS, [Effect.succeed([jsonKey([pullResponse({ head: BASE })])])]],
          ],
        },
        revision,
      );
      assert.strictEqual(finished.execution.revision, revision);
      assert.isTrue(finished.execution.requiresCi);
      assert.strictEqual(finished.decision._tag, "RunAwaitingCi");
      assert(finished.state._tag === "AwaitingCi");
      assert.strictEqual(finished.state.handoff.pullRequest, 815);
      assert.strictEqual(finished.state.handoff.head, BASE);
      assert.isTrue(Option.isNone(finished.failure));
    }),
);

it.live.each([
  {
    reason: "RepositoryMismatch",
    checkout: {
      branch: "",
      origin: [PULL_REF],
      github: [[PULL_REQUEST, [pullRequest(BRANCH, FORK)]]],
    },
    failure: "AgentFailure",
    detail: "pull request #815 comes from someone/usine, not from the Run's repository",
    reads: 1,
  },
  {
    reason: "VerificationTimedOut",
    checkout: {
      branch: "",
      origin: [PULL_REF],
      github: [[PULL_REQUEST, [Effect.never]]],
    },
    failure: "InfraFailure",
    detail: "the git and GitHub reads didn't finish within 30 seconds",
    reads: 3,
  },
  {
    reason: "GitHubReadFailed on invalid output after retries",
    checkout: {
      branch: "",
      origin: [PULL_REF],
      github: [[PULL_REQUEST, [Effect.succeed(["invalid JSON"])]]],
    },
    failure: "InfraFailure",
    detail: "GitHub couldn't be read: HarvestError: GitHub returned invalid pull request #815",
    reads: 3,
  },
] satisfies ReadonlyArray<{
  readonly reason: string;
  readonly checkout: Checkout;
  readonly failure: "AgentFailure" | "InfraFailure";
  readonly detail: string;
  readonly reads: number;
}>)(
  "an unverified pull request ($reason) fails with an $failure that names the reason",
  ({ checkout, failure, detail, reads }) =>
    Effect.gen(function* () {
      const finished = yield* finishHarvested("Finished the change.", checkout);
      assert.strictEqual(finished.decision._tag, "RunFailed");
      assert(Option.isSome(finished.failure));
      assert.strictEqual(finished.failure.value._tag, failure);
      assert.strictEqual(
        finished.failure.value.message,
        `CI can't wait on the pushed pull request: ${detail}`,
      );
      assert.strictEqual(tries(finished.commands, PULL_REQUEST), reads);
      assert.notInclude(finished.commands, INDEX);
      assert.lengthOf(
        finished.infos.filter(
          (logged) =>
            Array.isArray(logged) &&
            logged[0] === "Could not verify the pull request that CI waits on",
        ),
        1,
      );
    }),
);

it.live(
  "a report that still ends with the old CI handoff waits on the harvested head without its labels",
  () =>
    Effect.gen(function* () {
      const finished = yield* finishHarvested(handoff(OTHER), {
        branch: BRANCH,
        origin: [branchAt(HEAD)],
        github: [
          [BRANCH_PULL_REQUESTS, [Effect.succeed([jsonKey([pullResponse({ head: HEAD })])])]],
        ],
      });
      assert.strictEqual(finished.decision._tag, "RunAwaitingCi");
      assert(finished.state._tag === "AwaitingCi");
      assert.strictEqual(finished.state.handoff.head, HEAD);
      assert.strictEqual(finished.state.handoff.pullRequest, 815);
      assert.deepStrictEqual(finished.state.handoff.onGreen, []);
    }),
);

it.live(
  "a CI loop's success fails with an AgentFailure when the pushed branch has no open pull request",
  () =>
    Effect.gen(function* () {
      const finished = yield* finishHarvested("Finished the change.", {
        branch: BRANCH,
        origin: [branchAt(HEAD)],
        github: [[BRANCH_PULL_REQUESTS, [Effect.succeed([jsonKey([])])]]],
      });
      assert.isTrue(finished.execution.requiresCi);
      assert.strictEqual(finished.decision._tag, "RunFailed");
      assert.deepStrictEqual(
        Option.map(finished.failure, ({ message }) => message),
        Option.some(
          `CI can't wait on the pushed pull request: no open pull request has branch ${BRANCH} as its head`,
        ),
      );
    }),
);

/** GitHub's commit-to-pull-request index listing pull request 815 at `HEAD`. */
const indexed: Answer = Effect.succeed([jsonKey([[pullResponse({ head: HEAD })]])]);

it.live("a plain success waits on CI after retrying a failed read of the named branch", () =>
  Effect.gen(function* () {
    const finished = yield* finishHarvested("Finished the change.", {
      branch: BRANCH,
      origin: [branchAt(HEAD)],
      github: [
        [
          BRANCH_PULL_REQUESTS,
          [ghFailed, Effect.succeed([jsonKey([pullResponse({ head: HEAD })])])],
        ],
      ],
    });
    assert.strictEqual(finished.decision._tag, "RunAwaitingCi");
    assert(finished.state._tag === "AwaitingCi");
    assert.strictEqual(finished.state.handoff.pullRequest, 815);
    assert.strictEqual(finished.state.handoff.head, HEAD);
    assert.isTrue(Option.isNone(finished.failure));
    assert.strictEqual(tries(finished.commands, BRANCH_PULL_REQUESTS), 2);
    assert.lengthOf(
      finished.warnings.filter(
        (logged) =>
          Array.isArray(logged) &&
          logged[0] === `Could not read the pull requests of branch ${BRANCH} on GitHub; retrying`,
      ),
      1,
    );
  }),
);

it.live("a plain success waits on CI when the first verification times out", () =>
  Effect.gen(function* () {
    const finished = yield* finishHarvested("Finished the change.", {
      branch: BRANCH,
      origin: [branchAt(HEAD)],
      github: [
        [
          BRANCH_PULL_REQUESTS,
          [Effect.never, Effect.succeed([jsonKey([pullResponse({ head: HEAD })])])],
        ],
      ],
    });
    assert.strictEqual(finished.decision._tag, "RunAwaitingCi");
    assert.isTrue(Option.isNone(finished.failure));
    const timings = finished.infos.flatMap((logged) =>
      Array.isArray(logged) &&
      logged[0] === "Ran a read that verifies the pull request that CI waits on" &&
      logged[1].command === BRANCH_PULL_REQUESTS
        ? [{ durationMs: logged[1].durationMs, outcome: logged[1].outcome }]
        : [],
    );
    assert.deepStrictEqual(timings, [
      { durationMs: 30_000, outcome: "interrupted" },
      { durationMs: 0, outcome: "succeeded" },
    ]);
  }),
);

it.live(
  "a plain success needs the operator after exhausting reads of the pull request whose ref is the detached checkout's HEAD",
  () =>
    Effect.gen(function* () {
      const finished = yield* finishHarvested("Finished the change.", {
        branch: "",
        origin: [PULL_REF],
        github: [[PULL_REQUEST, [ghFailed]]],
      });
      assert.strictEqual(finished.decision._tag, "RunFailed");
      assert(Option.isSome(finished.failure));
      assert.strictEqual(finished.failure.value._tag, "InfraFailure");
      assert.strictEqual(
        finished.failure.value.message,
        "CI can't wait on the pushed pull request: GitHub couldn't be read: GhFailed: gh: Bad Gateway (HTTP 502)",
      );
      assert.strictEqual(tries(finished.commands, PULL_REQUEST), 3);
      assert.lengthOf(
        finished.warnings.filter(
          (logged) =>
            Array.isArray(logged) &&
            logged[0] === "Could not read pull request #815 on GitHub; retrying",
        ),
        2,
      );
    }),
);

// GitHub's commit-to-pull-request index can lag, so the detached checkout's pull request ref is
// read by number.
it.live(
  "a CI loop's success from a detached checkout waits on the open pull request from the Run's repository",
  () =>
    Effect.gen(function* () {
      const finished = yield* finishHarvested("Finished the change.", {
        branch: "",
        origin: [PULL_REF],
        github: [
          [PULL_REQUEST, [pullRequest(BRANCH, OWN, HEAD)]],
          [INDEX, [indexed]],
        ],
      });
      assert.strictEqual(finished.decision._tag, "RunAwaitingCi");
      assert.isTrue(Option.isNone(finished.failure));
      assert.notInclude(finished.commands, INDEX);
      assert.notInclude(finished.commands, BRANCH_PULL_REQUESTS);
    }),
);

it.live(
  "a detached success with one unreadable candidate branch waits on the other branch's open pull request",
  () =>
    Effect.gen(function* () {
      const finished = yield* finishHarvested("Finished the change.", {
        branch: "",
        origin: [`${HEAD}\trefs/heads/unreadable`, branchAt(HEAD)],
        github: [
          [
            "gh api repos/basaltbytes/usine/pulls?head=basaltbytes:unreadable&state=open&per_page=100",
            [ghFailed],
          ],
          [BRANCH_PULL_REQUESTS, [Effect.succeed([jsonKey([pullResponse({ head: HEAD })])])]],
        ],
      });
      assert.strictEqual(finished.decision._tag, "RunAwaitingCi");
      assert.lengthOf(
        finished.warnings.filter(
          (logged) =>
            Array.isArray(logged) &&
            logged[0] ===
              "Could not read one candidate's pull requests; CI waits on the other candidates' open pull requests",
        ),
        1,
      );
    }),
);

it.live.each([
  { problem: "isn't on origin", origin: [PULL_REF] },
  {
    problem: `is at ${OTHER} on origin, not at the checkout's HEAD ${HEAD}`,
    origin: [branchAt(OTHER)],
  },
])(
  "a plain success fails without a second verification and keeps its report when its branch $problem",
  ({ problem, origin }) =>
    Effect.gen(function* () {
      const finished = yield* finishHarvested("Finished the change.", {
        branch: BRANCH,
        origin,
        github: [
          [BRANCH_PULL_REQUESTS, [Effect.succeed([jsonKey([pullResponse({ head: HEAD })])])]],
        ],
      });
      assert.strictEqual(finished.decision._tag, "RunFailed");
      assert(Option.isSome(finished.failure));
      assert.strictEqual(finished.failure.value._tag, "AgentFailure");
      assert.strictEqual(
        finished.failure.value.message,
        `CI can't wait on the pushed pull request: branch ${BRANCH} ${problem}`,
      );
      // A second read could find a later push and turn the mismatch into a CI wait.
      assert.strictEqual(tries(finished.commands, LS_REMOTE), 1);
      assert.deepStrictEqual(logsOf(finished.warnings, RETRYING), []);
      assert.deepStrictEqual(logsOf(finished.infos, SKIPPED_RETRY), []);
      assertReportKept(finished);
    }),
);

it.live(
  "a detached success fails when candidate branches have no open pull request despite a matching PR ref",
  () =>
    Effect.gen(function* () {
      const finished = yield* finishHarvested("Finished the change.", {
        branch: "",
        origin: [`${HEAD}\trefs/heads/no-pr`, branchAt(HEAD), `${OTHER}\trefs/heads/old`, PULL_REF],
        github: [
          [
            "gh api repos/basaltbytes/usine/pulls?head=basaltbytes:no-pr&state=open&per_page=100",
            [Effect.succeed([jsonKey([])])],
          ],
          [BRANCH_PULL_REQUESTS, [Effect.succeed([jsonKey([])])]],
          [INDEX, [indexed]],
        ],
      });
      assert.strictEqual(finished.decision._tag, "RunFailed");
      assert.notInclude(finished.commands, INDEX);
      assert(Option.isSome(finished.failure));
      assert.strictEqual(finished.failure.value._tag, "AgentFailure");
      assert.strictEqual(
        finished.failure.value.message,
        `CI can't wait on the pushed pull request: no open pull request has the checkout's HEAD ${HEAD} as its head`,
      );
    }),
);
