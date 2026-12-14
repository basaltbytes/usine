import { assert, it } from "@effect/vitest";
import { WorkflowRerun, WorkflowRunId } from "@usine/core/ci";
import { Effect } from "effect";
import { GitHubChecks } from "../../src/checks.ts";
import { head, json, repository, withClient, withoutActions } from "./support.ts";

const request = WorkflowRerun.make({
  repository,
  workflowRunId: WorkflowRunId.make(42),
  failedOnly: false,
});
const run = {
  id: 42,
  run_attempt: 1,
  status: "completed",
  head_sha: head,
  head_branch: "feature",
  event: "push",
  repository: { id: 1, full_name: repository },
  head_repository: { id: 1 },
  pull_requests: [{ number: 7, base: { repo: { id: 1 } } }],
};
const url = `https://api.github.com/repos/${repository}/actions/runs/42`;
const repo = { id: 1, default_branch: "main" };

it.effect("reruns a pull request run or failed jobs on the default branch", () => {
  const posts: Array<string> = [];
  return Effect.gen(function* () {
    const checks = yield* GitHubChecks;
    const all = yield* checks.prepareRerun(request);
    assert.equal(all.run.head, head);
    assert.equal(all.run.scope, "pull_request");
    const linked = yield* all.pullRequests;
    assert.deepStrictEqual<ReadonlyArray<number>>(linked, [7]);
    yield* all.submit;
    const failed = yield* checks.prepareRerun(WorkflowRerun.make({ ...request, failedOnly: true }));
    assert.equal(failed.run.head, head);
    assert.equal(failed.run.attempt, 2);
    assert.equal(failed.run.scope, "default_branch");
    const unlinked = yield* failed.pullRequests;
    assert.isEmpty(unlinked);
    yield* failed.submit;
    assert.deepStrictEqual(posts, [`${url}/rerun`, `${url}/rerun-failed-jobs`]);
  }).pipe(
    Effect.provide(
      withClient((path, method) => {
        if (method === "POST") {
          posts.push(path);
          return new Response(null, { status: 201 });
        }
        if (path !== url) return json(repo);
        return json(
          posts.length === 0
            ? run
            : { ...run, pull_requests: [], head_branch: "main", run_attempt: 2 },
        );
      }),
    ),
  );
});

it.effect("reports the returned run identity and status for the eligibility check", () =>
  Effect.gen(function* () {
    const prepared = yield* (yield* GitHubChecks).prepareRerun(request);
    assert.equal(prepared.run.repository, "other/repo");
    assert.equal(prepared.run.workflowRunId, 43);
    assert.isFalse(prepared.run.completed);
  }).pipe(
    Effect.provide(
      withClient(() =>
        json({
          ...run,
          id: 43,
          repository: { ...run.repository, full_name: "other/repo" },
          status: "queued",
        }),
      ),
    ),
  ),
);

for (const [reason, fields] of Object.entries({
  "a pull request linked to another repository": {
    pull_requests: [{ number: 7, base: { repo: { id: 2 } } }],
  },
  "a repository ID different from the default branch lookup": {
    pull_requests: [],
    head_branch: "main",
    repository: { ...run.repository, id: 2 },
  },
  "a feature branch": { pull_requests: [] },
  "a fork's default branch": { pull_requests: [], head_repository: { id: 2 }, head_branch: "main" },
})) {
  it.effect(`identifies ${reason} as outside the pull request and default branch scope`, () =>
    Effect.gen(function* () {
      const prepared = yield* (yield* GitHubChecks).prepareRerun(request);
      assert.equal(prepared.run.scope, "other");
    }).pipe(
      Effect.provide(
        withClient((path, method) => {
          assert.equal(method, "GET");
          return json(path === url ? { ...run, ...fields } : repo);
        }),
      ),
    ),
  );
}

it.effect.each(["pull_request", "pull_request_target"])(
  "recognizes a fork's %s event even when GitHub omits pull request links",
  (event) =>
    Effect.gen(function* () {
      const prepared = yield* (yield* GitHubChecks).prepareRerun(request);
      assert.equal(prepared.run.scope, "pull_request");
      const linked = yield* prepared.pullRequests;
      assert.deepStrictEqual<ReadonlyArray<number>>(linked, [7]);
    }).pipe(
      Effect.provide(
        withClient((path) => {
          if (path === `https://api.github.com/repos/${repository}/commits/${head}/pulls`)
            return json([...run.pull_requests, { number: 8, base: { repo: { id: 2 } } }]);
          assert.equal(path, url);
          return json({ ...run, event, head_repository: { id: 2 }, pull_requests: [] });
        }),
      ),
    ),
);

it.effect("preserves GitHub's 403 reason for a workflow older than a month", () => {
  const message = "Unable to retry this workflow run because it was created over a month ago";
  return Effect.gen(function* () {
    const { submit } = yield* (yield* GitHubChecks).prepareRerun(request);
    const error = yield* Effect.flip(submit);
    assert.equal(error._tag, "GitHubApiError");
    assert.include(error.message, message);
  }).pipe(
    Effect.provide(
      withClient((_, method) =>
        method === "GET" ? json(run) : Response.json({ message }, { status: 403 }),
      ),
    ),
  );
});

it.effect("names actions: write when GitHub refuses the integration", () =>
  Effect.gen(function* () {
    const { submit } = yield* (yield* GitHubChecks).prepareRerun(request);
    const error = yield* Effect.flip(submit);
    assert.equal(error._tag, "AppPermissionError");
    assert.include(error.message, "actions: write");
  }).pipe(
    Effect.provide(
      withClient((_, method) =>
        method === "GET"
          ? json(run)
          : Response.json({ message: "Resource not accessible by integration" }, { status: 403 }),
      ),
    ),
  ),
);

it.effect("refuses a withheld Actions grant before contacting GitHub", () =>
  Effect.gen(function* () {
    const error = yield* Effect.flip((yield* GitHubChecks).prepareRerun(request));
    assert.equal(error._tag, "AppPermissionError");
    assert.include(error.message, "actions: write");
  }).pipe(
    Effect.provide(withClient(() => assert.fail("unexpected GitHub request"), withoutActions)),
  ),
);
