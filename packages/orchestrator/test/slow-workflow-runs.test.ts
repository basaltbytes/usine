// @module-tag timing
import { NodeServices } from "@effect/platform-node";
import { assert, it } from "@effect/vitest";
import { WorkflowRunId } from "@usine/core/ci";
import { jsonKey } from "@usine/core/json-key";
import { RunEngine } from "@usine/engine/engine";
import { CheckSnapshot, GitHubChecks } from "@usine/github/checks";
import { CheckRunAccess, GitHubIdentity } from "@usine/github/identity";
import { type Duration, Effect, Layer, Option, Redacted, Ref } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { CiMonitor } from "../src/ci/ci.ts";
import {
  type CiScenario,
  failedAttempt,
  gateRunId,
  head,
  openWait,
  passCiDeadline,
  projectInstance,
  repository,
  rerunPasses,
  scenario,
} from "./support/reconcile.ts";

// Reads GitHub through a client that answers each request after the delay that `delay` gives its
// URL. `respond` runs when the request starts.
const slowGitHub = (delay: (url: string) => Duration.Input, respond: (url: string) => Response) =>
  GitHubChecks.layer.pipe(
    Layer.provide(
      Layer.mock(GitHubIdentity)({
        kind: "personal",
        token: Effect.succeed({ value: Redacted.make("gho_test") }),
        checkRuns: Effect.succeed(CheckRunAccess.make({ post: "unavailable", ownApps: [] })),
      }),
    ),
    Layer.provide(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.sync(() => respond(request.url)).pipe(
            Effect.tap(() => TestClock.adjust(delay(request.url))),
            Effect.map((response) => HttpClientResponse.fromWeb(request, response)),
          ),
        ),
      ),
    ),
  );

const runIdsFrom = (runs: number) => Array.from({ length: runs }, (_, index) => gateRunId + index);

const workflowRunsResponse = (
  runs: number,
  state: { readonly status: string; readonly conclusion: string | null },
) =>
  new Response(
    jsonKey({
      total_count: runs,
      workflow_runs: runIdsFrom(runs).map((id) => ({
        ...state,
        id,
        name: "CI",
        workflow_id: id,
        event: "pull_request",
        path: ".github/workflows/ci.yml",
        run_number: 1,
        html_url: `https://github.com/${repository}/actions/runs/${id}`,
      })),
    }),
  );

const jobsResponse = (
  jobs: ReadonlyArray<{
    readonly id: number;
    readonly name: string;
    readonly status: string;
    readonly conclusion: string | null;
  }>,
) =>
  new Response(
    jsonKey({
      total_count: jobs.length,
      jobs: jobs.map((job) => ({ ...job, started_at: null, completed_at: null })),
    }),
  );

// The first of the runs still going has a failed job beside a queued one, so the reader also reads
// the workflow file.
const slowWorkflowRuns = (runs: number, delay: (url: string) => Duration.Input) =>
  slowGitHub(delay, (url) => {
    if (url.includes("/contents/")) return new Response("jobs: { windows: {}, linux: {} }");
    if (url.includes("/jobs"))
      return jobsResponse([
        { id: 9002, name: "linux", status: "queued", conclusion: null },
        ...(url.includes(`/runs/${gateRunId}/`)
          ? [{ id: 9006, name: "windows", status: "completed", conclusion: "failure" }]
          : []),
      ]);
    return workflowRunsResponse(runs, { status: "in_progress", conclusion: null });
  });

// Reads the workflow runs through `reader`, with the deadline that the monitor sets.
const readThrough = (setup: CiScenario, reader: GitHubChecks["Service"]) =>
  Ref.set(
    setup.workflowRuns,
    Ref.get(setup.needsDeadline).pipe(
      Effect.flatMap((deadline) =>
        reader.workflowRuns(repository, head, Option.getOrUndefined(deadline)),
      ),
    ),
  );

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
          yield* readThrough(setup, reader);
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
            runIdsFrom(runs).map((id) => WorkflowRunId.make(id)),
          );
          yield* rerunPasses(setup, fixtureInstance, runId);
        }).pipe(Effect.provide(setup.runtime));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

// Five canceled runs, each with a gate job that needs the workflow file. GitHub allows one request
// more than the reads of the runs and their jobs, which end after the deadline of the file reads.
const lastRequestAfterRuns = () => {
  let requests = 0;
  return slowGitHub(
    () => "1.3 seconds",
    (url) => {
      requests += 1;
      if (requests > 7)
        return new Response("{}", { status: 429, headers: { "retry-after": "60" } });
      if (url.includes("/contents/"))
        return new Response("jobs: { windows: {}, ci: { needs: windows } }");
      if (url.includes("/check-runs"))
        return new Response(
          jsonKey({
            total_count: 1,
            check_runs: [
              {
                name: "external",
                status: "in_progress",
                started_at: "1970-01-01T00:00:00Z",
                details_url: null,
              },
            ],
          }),
        );
      if (url.includes("/jobs"))
        return jobsResponse([
          { id: 9002, name: "windows", status: "completed", conclusion: "cancelled" },
          { id: 9006, name: "ci", status: "completed", conclusion: "failure" },
        ]);
      return workflowRunsResponse(5, { status: "completed", conclusion: "cancelled" });
    },
  );
};

it.effect("workflow files past their deadline leave the last request to the pending jobs", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixtureInstance = yield* projectInstance(repository);
      const setup = yield* scenario(1);
      yield* Effect.gen(function* () {
        const runId = yield* openWait(setup.timeoutSeconds);
        const reader = yield* GitHubChecks.pipe(Effect.provide(lastRequestAfterRuns()));
        yield* readThrough(setup, reader);
        yield* Ref.set(setup.pendingDetails, Option.some(reader.pendingDetails));
        yield* Ref.set(
          setup.observed,
          CheckSnapshot.make({ pullRequestState: "open", head, state: "pending" }),
        );
        yield* passCiDeadline(setup);
        yield* (yield* CiMonitor).reconcile(fixtureInstance, Option.none());

        const incomplete = yield* (yield* RunEngine).inspect(runId);
        assert(incomplete.run.state._tag === "Failed");
        const { failure } = failedAttempt(incomplete);
        assert.include(failure.message, "external has been running for");
        assert.deepStrictEqual(
          incomplete.run.state.incompleteWorkflowRunIds,
          runIdsFrom(5).map((id) => WorkflowRunId.make(id)),
        );
      }).pipe(Effect.provide(setup.runtime));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);
