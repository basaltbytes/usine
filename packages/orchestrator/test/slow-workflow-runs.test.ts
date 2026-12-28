// @module-tag timing
import { NodeServices } from "@effect/platform-node";
import { assert, it } from "@effect/vitest";
import { WorkflowRunId } from "@usine/core/ci";
import { jsonKey } from "@usine/core/json-key";
import { RunEngine } from "@usine/engine/engine";
import { CheckSnapshot, GitHubChecks } from "@usine/github/checks";
import { GitHubIdentity } from "@usine/github/identity";
import { type Duration, Effect, Layer, Option, Redacted, Ref } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { CiMonitor } from "../src/ci/ci.ts";
import {
  gateRunId,
  head,
  openWait,
  passCiDeadline,
  projectInstance,
  repository,
  rerunPasses,
  scenario,
} from "./support/reconcile.ts";

// GitHub answers each request after the delay that `delay` gives its URL. The first of the runs
// still going has a failed job beside a queued one, so the reader also reads the workflow file.
const slowWorkflowRuns = (runs: number, delay: (url: string) => Duration.Input) => {
  const runIds = Array.from({ length: runs }, (_, index) => gateRunId + index);
  const respond = (url: string) => {
    if (url.includes("/contents/")) return new Response("jobs: { windows: {}, linux: {} }");
    if (url.includes("/jobs")) {
      const jobs = [
        { id: 9002, name: "linux", status: "queued", conclusion: null },
        ...(url.includes(`/runs/${gateRunId}/`)
          ? [{ id: 9006, name: "windows", status: "completed", conclusion: "failure" }]
          : []),
      ].map((job) => ({ ...job, started_at: null, completed_at: null }));
      return new Response(jsonKey({ total_count: jobs.length, jobs }));
    }
    return new Response(
      jsonKey({
        total_count: runs,
        workflow_runs: runIds.map((id) => ({
          id,
          name: "CI",
          workflow_id: id,
          event: "pull_request",
          path: ".github/workflows/ci.yml",
          run_number: 1,
          status: "in_progress",
          conclusion: null,
          html_url: `https://github.com/${repository}/actions/runs/${id}`,
        })),
      }),
    );
  };
  return GitHubChecks.layer.pipe(
    Layer.provide(
      Layer.mock(GitHubIdentity)({
        kind: "personal",
        token: Effect.succeed({ value: Redacted.make("gho_test") }),
      }),
    ),
    Layer.provide(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          TestClock.adjust(delay(request.url)).pipe(
            Effect.map(() => HttpClientResponse.fromWeb(request, respond(request.url))),
          ),
        ),
      ),
    ),
  );
};

it.effect.each([
  { case: "one run with 4-second responses", runs: 1, delay: () => "4 seconds" },
  { case: "five runs with 1.5-second responses", runs: 5, delay: () => "1.5 seconds" },
  {
    case: "a workflow file that takes 30 seconds",
    runs: 1,
    delay: (url: string) => (url.includes("/contents/") ? "30 seconds" : "1 second"),
  },
] as const)(
  "at the deadline, the failure still names every workflow run despite $case",
  ({ runs, delay }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixtureInstance = yield* projectInstance(repository);
        const setup = yield* scenario(1);
        yield* Effect.gen(function* () {
          const runId = yield* openWait(setup.timeoutSeconds);
          const reader = yield* GitHubChecks.pipe(Effect.provide(slowWorkflowRuns(runs, delay)));
          yield* Ref.set(
            setup.workflowRuns,
            Ref.get(setup.needsDeadline).pipe(
              Effect.flatMap((deadline) =>
                reader.workflowRuns(repository, head, Option.getOrUndefined(deadline)),
              ),
            ),
          );
          yield* Ref.set(
            setup.observed,
            CheckSnapshot.make({ pullRequestState: "open", head, state: "pending" }),
          );
          yield* passCiDeadline(setup);
          yield* (yield* CiMonitor).reconcile(fixtureInstance, Option.none());

          const incomplete = yield* (yield* RunEngine).inspect(runId);
          assert(incomplete.run.state._tag === "Failed");
          assert.deepStrictEqual(
            incomplete.run.state.incompleteWorkflowRunIds,
            Array.from({ length: runs }, (_, index) => WorkflowRunId.make(gateRunId + index)),
          );
          yield* rerunPasses(setup, fixtureInstance, runId);
        }).pipe(Effect.provide(setup.runtime));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);
