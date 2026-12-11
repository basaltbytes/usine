import { assert, it } from "@effect/vitest";
import { canonicalRepositoryName, RepositoryName } from "@usine/core/repository";
import { advance, type RepositoryOutcome } from "../src/failure-streaks.ts";

interface Failure {
  readonly repository: RepositoryName;
  readonly errorTag: string;
  readonly message: string;
}

const repository = RepositoryName.make("basaltbytes/usine");
const githubFailure: Failure = { repository, errorTag: "GitHubApiError", message: "502" };
const configFailure: Failure = { repository, errorTag: "ConfigFileError", message: "Invalid loop" };
const failed: RepositoryOutcome<Failure> = {
  _tag: "Failed",
  repository,
  failure: githubFailure,
  failures: [],
};

it("reports the third failed observation, preserves incomplete ones, and clears on success or removal", () => {
  const first = advance(new Map(), [repository], [{ ...failed, failures: [configFailure] }]);
  assert.deepStrictEqual(first.failures, [configFailure]);
  assert.deepStrictEqual(first.decisions, [{ _tag: "Counting", repository, consecutive: 1 }]);
  const second = advance(first.streaks, [repository], [failed]);
  assert.deepStrictEqual(second.failures, []);
  const third = advance(second.streaks, [repository], [failed]);
  assert.deepStrictEqual(third.failures, [githubFailure]);
  assert.deepStrictEqual(third.decisions, [{ _tag: "Reported", repository, consecutive: 3 }]);

  for (const _tag of ["RateLimited", "Skipped"] as const) {
    const paused = advance(third.streaks, [repository], [{ _tag, repository, failures: [] }]);
    assert.deepStrictEqual(paused.streaks, third.streaks);
    assert.deepStrictEqual(paused.failures, [githubFailure]);
    assert.deepStrictEqual(paused.decisions, [{ _tag: "Preserved", repository }]);
    const resumed = advance(paused.streaks, [repository], [failed]);
    assert.deepStrictEqual(resumed.decisions, [{ _tag: "Reported", repository, consecutive: 4 }]);
  }
  assert.deepStrictEqual(advance(third.streaks, [repository], []).streaks, third.streaks);
  const recovered = advance(
    third.streaks,
    [repository],
    [{ _tag: "Polled", repository, failures: [] }],
  );
  assert.deepStrictEqual(recovered.failures, []);
  assert.strictEqual(recovered.streaks.size, 0);
  assert.deepStrictEqual(recovered.decisions, [
    { _tag: "Recovered", repository, previousConsecutive: 3 },
  ]);
  assert.deepStrictEqual(advance(recovered.streaks, [repository], [failed]).failures, []);
  const removed = advance(third.streaks, [], []);
  assert.strictEqual(removed.streaks.size, 0);
  assert.deepStrictEqual(removed.failures, []);
  assert.deepStrictEqual(removed.decisions, []);
  assert.strictEqual(
    third.streaks.get(canonicalRepositoryName(repository))?.consecutiveFailures,
    3,
  );
});

it("counts the GitHub failures of a completed observation and keeps the others out of the streak", () => {
  const observed: RepositoryOutcome<Failure> = {
    _tag: "Polled",
    repository,
    failures: [githubFailure, githubFailure, configFailure],
  };
  const first = advance(new Map(), [repository, repository], [observed]);
  assert.deepStrictEqual(first.decisions, [{ _tag: "Counting", repository, consecutive: 1 }]);
  assert.deepStrictEqual(first.failures, [configFailure]);
  const third = advance(
    advance(first.streaks, [repository], [observed]).streaks,
    [repository],
    [observed],
  );
  assert.deepStrictEqual(third.failures, [configFailure, githubFailure, githubFailure]);
  const recovered = advance(third.streaks, [repository], [{ ...observed, failures: [] }]);
  assert.deepStrictEqual(recovered.failures, []);
  assert.strictEqual(recovered.streaks.size, 0);
});
