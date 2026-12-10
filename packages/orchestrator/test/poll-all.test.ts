import { assert, it } from "@effect/vitest";
import { GitHubLabelName } from "@usine/core/label";
import { EventId } from "@usine/core/event";
import { RepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { Claimed } from "@usine/engine/engine";
import { GitHubApiError, GitHubRateLimitError } from "@usine/github/github-app";
import type { FailureStreak } from "@usine/github/failure-streaks";
import { DateTime, Effect, Option, Ref } from "effect";
import {
  type InterruptedRepositoryCycle,
  LabelFinding,
  latestPollAt,
  PollFailure,
  type RepositoryCycle,
} from "../src/plugins/bundled/github/polling/cycle.ts";
import { pollAll } from "../src/plugins/bundled/github/polling/poll-all.ts";

const repository = RepositoryName.make("basaltbytes/usine");
const sibling = RepositoryName.make("basaltbytes/sibling");
const watched = [repository, sibling].map((name) => ({ repository: name }));
const submission = Claimed.make({ eventId: EventId.make("event"), runId: RunId.make("run") });
const polled: RepositoryCycle = {
  _tag: "Polled",
  changedItems: 2,
  submissions: [submission],
  revokedRuns: 1,
  failures: [],
  preflightFindings: [],
  nextPollAt: Option.none(),
};

const makeStreaks = () => Ref.make<ReadonlyMap<string, FailureStreak<PollFailure>>>(new Map());

it.effect("isolates a repository's failure and reports it after the streak rule", () =>
  Effect.gen(function* () {
    const streaks = yield* makeStreaks();
    const failing = yield* Ref.make(false);
    const dependencies = {
      pollRepository: ({ repository: repo }: (typeof watched)[number]) =>
        Effect.gen(function* () {
          if (repo === repository && (yield* Ref.get(failing))) {
            return yield* GitHubApiError.make({
              operation: "poll-repository-changes",
              status: Option.some(502),
              message: "unavailable",
            });
          }
          return polled;
        }),
      defer: () => Effect.void,
    };
    const first = yield* pollAll(watched, streaks, dependencies);
    assert.strictEqual(first.repositories, 2);
    assert.strictEqual(first.changedItems, 4);
    assert.deepStrictEqual(first.submissions, [submission, submission]);
    assert.strictEqual(first.revokedRuns, 2);
    assert.deepStrictEqual(first.failures, []);

    yield* Ref.set(failing, true);
    assert.deepStrictEqual((yield* pollAll(watched, streaks, dependencies)).failures, []);
    assert.deepStrictEqual((yield* pollAll(watched, streaks, dependencies)).failures, []);
    const failed = yield* pollAll(watched, streaks, dependencies);
    assert.strictEqual(failed.changedItems, 2);
    assert.deepStrictEqual(failed.submissions, [submission]);
    assert.strictEqual(failed.revokedRuns, 1);
    assert.deepStrictEqual(
      failed.failures.map(({ repository, errorTag, status }) => ({
        repository,
        errorTag,
        status,
      })),
      [{ repository, errorTag: "GitHubApiError", status: 502 }],
    );

    yield* Ref.set(failing, false);
    const recovered = yield* pollAll(watched, streaks, dependencies);
    assert.deepStrictEqual(recovered.failures, []);
    assert.strictEqual((yield* Ref.get(streaks)).size, 0);
    const removed = yield* pollAll([], streaks, dependencies);
    assert.strictEqual(removed.repositories, 0);
  }),
);

it.effect("combines completed and interrupted label findings and defers the latest backoff", () =>
  Effect.gen(function* () {
    const streaks = yield* makeStreaks();
    const finding = LabelFinding.make({
      repository,
      label: GitHubLabelName.make("ready"),
      errorTag: "GitHubApiError",
      message: "label creation failed",
    });
    const failure = PollFailure.make({
      repository,
      errorTag: "PluginError",
      message: "the intake couldn't store the catalog",
    });
    const requested = Option.some(DateTime.makeUnsafe(180_000));
    const interrupted: InterruptedRepositoryCycle = {
      _tag: "InterruptedRepositoryCycle",
      error: GitHubRateLimitError.make({
        operation: "poll-repository-changes",
        retryAt: DateTime.makeUnsafe(120_000),
        message: "rate limited",
      }),
      failures: [failure],
      preflightFindings: [finding],
      nextPollAt: requested,
    };
    const deferred = yield* Ref.make(Option.none<DateTime.Utc>());
    const siblingFinding = LabelFinding.make({ ...finding, repository: sibling });
    const cycle = yield* pollAll(watched, streaks, {
      pollRepository: ({ repository: repo }) =>
        repo === repository
          ? Effect.fail(interrupted)
          : Effect.succeed({
              ...polled,
              _tag: "RateLimited",
              preflightFindings: [siblingFinding],
              nextPollAt: Option.some(DateTime.makeUnsafe(60_000)),
            } satisfies RepositoryCycle),
      defer: (until) => Ref.update(deferred, (current) => latestPollAt([current, until])),
    });
    assert.deepStrictEqual(cycle.failures, [failure]);
    assert.deepStrictEqual(cycle.preflightFindings, [finding, siblingFinding]);
    assert.deepStrictEqual(cycle.nextPollAt, requested);
    const requestedBackoff = yield* Ref.get(deferred);
    assert.deepStrictEqual(requestedBackoff, requested);
    assert.strictEqual(cycle.changedItems, 2);
  }),
);
