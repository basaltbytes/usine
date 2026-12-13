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
  pull_requests: [{ base: { repo: { id: 1 } } }],
};
const url = `https://api.github.com/repos/${repository}/actions/runs/42`;
const repo = { id: 1, default_branch: "main" };

it.effect("reruns a pull request run or failed jobs on the default branch", () => {
  const posts: Array<string> = [];
  return Effect.gen(function* () {
    const checks = yield* GitHubChecks;
    const all = yield* checks.rerunWorkflow(request);
    assert.equal(all, head);
    const failed = yield* checks.rerunWorkflow(
      WorkflowRerun.make({ ...request, failedOnly: true }),
    );
    assert.equal(failed, head);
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

for (const [reason, fields] of Object.entries({
  "a different repository": { repository: { ...run.repository, full_name: "other/repo" } },
  "a feature branch": { pull_requests: [] },
  "a fork's default branch": { pull_requests: [], head_repository: { id: 2 }, head_branch: "main" },
  "a running workflow": { status: "queued" },
  "a third rerun": { run_attempt: 3 },
})) {
  it.effect(`refuses ${reason} before writing`, () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip((yield* GitHubChecks).rerunWorkflow(request));
      assert.equal(error._tag, "GitHubApiError");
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

it.effect("names actions: write when GitHub refuses a rerun", () =>
  Effect.gen(function* () {
    const error = yield* Effect.flip((yield* GitHubChecks).rerunWorkflow(request));
    assert.include(error.message, "actions: write");
  }).pipe(
    Effect.provide(
      withClient((_, method) =>
        method === "GET" ? json(run) : new Response(null, { status: 403 }),
      ),
    ),
  ),
);

it.effect("refuses a withheld Actions grant before contacting GitHub", () =>
  Effect.gen(function* () {
    const error = yield* Effect.flip((yield* GitHubChecks).rerunWorkflow(request));
    assert.equal(error._tag, "AppPermissionError");
    assert.include(error.message, "actions: write");
  }).pipe(
    Effect.provide(withClient(() => assert.fail("unexpected GitHub request"), withoutActions)),
  ),
);
