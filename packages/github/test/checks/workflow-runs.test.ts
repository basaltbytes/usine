import { assert, it } from "@effect/vitest";
import { Effect, Option } from "effect";
import { GitHubChecks, type WorkflowJob } from "../../src/checks.ts";
import { head, json, repository, withClient } from "./support.ts";

const workflowRun = (
  id: number,
  fields: {
    name: string;
    workflow: number;
    number: number;
    conclusion: string | null;
    event?: string;
  },
) => ({
  id,
  name: fields.name,
  workflow_id: fields.workflow,
  event: fields.event ?? "pull_request",
  run_number: fields.number,
  status: fields.conclusion === null ? "in_progress" : "completed",
  conclusion: fields.conclusion,
  html_url: `https://github.com/${repository}/actions/runs/${id}`,
});

const runJob = (conclusion: string | null, name = `job-${conclusion ?? "running"}`, id = 1) => ({
  id,
  name,
  status: conclusion === null ? "in_progress" : "completed",
  conclusion,
  started_at: "2026-11-04T18:20:00Z",
  completed_at: conclusion === null ? null : "2026-11-04T18:21:52Z",
});

it.effect("reports the latest failed or canceled workflow runs on a head with their jobs", () => {
  const requested: Array<string> = [];
  return Effect.gen(function* () {
    const { failed: runs, running } = yield* (yield* GitHubChecks).workflowRuns(repository, head);
    assert.deepStrictEqual(running, []);
    assert.deepStrictEqual(
      runs.map(({ id, workflow, conclusion, jobs }) => ({
        id,
        workflow,
        conclusion,
        failedJobs: jobs.filter(({ failed }) => failed).map(({ name }) => name),
      })),
      [
        { id: 42672750451, workflow: "CI", conclusion: "failure", failedJobs: [] },
        { id: 42672750206, workflow: "Worker image", conclusion: "cancelled", failedJobs: [] },
        { id: 50, workflow: "Lint", conclusion: "failure", failedJobs: ["job-failure"] },
      ],
    );
    assert.strictEqual(runs[0]?.url, `https://github.com/${repository}/actions/runs/42672750451`);
    assert.include(requested[0] ?? "", `/actions/runs?head_sha=${head}&per_page=100&page=1`);
    assert.notInclude(requested.join("\n"), "/runs/30/jobs");
    assert.notInclude(requested.join("\n"), "/runs/40/jobs");
    assert.notInclude(requested.join("\n"), "/runs/60/jobs");
  }).pipe(
    Effect.provide(
      withClient((url) => {
        requested.push(url);
        if (url.includes("/actions/runs?"))
          return json({
            total_count: 6,
            workflow_runs: [
              workflowRun(60, {
                name: "CI",
                workflow: 1,
                number: 10,
                conclusion: "success",
                event: "push",
              }),
              workflowRun(42672750451, {
                name: "CI",
                workflow: 1,
                number: 9,
                conclusion: "failure",
              }),
              workflowRun(30, { name: "CI", workflow: 1, number: 8, conclusion: "cancelled" }),
              workflowRun(42672750206, {
                name: "Worker image",
                workflow: 2,
                number: 4,
                conclusion: "cancelled",
              }),
              workflowRun(40, { name: "Docs", workflow: 3, number: 2, conclusion: "success" }),
              workflowRun(50, { name: "Lint", workflow: 4, number: 7, conclusion: "failure" }),
            ],
          });
        if (url.includes("/runs/50/jobs"))
          return json({ total_count: 2, jobs: [runJob("success"), runJob("failure")] });
        return json({ total_count: 2, jobs: [runJob("success"), runJob("skipped")] });
      }),
    ),
  );
});

// The jobs of CI run 43098104121 on 2026-11-11: the gate job failed because the jobs it needs
// stayed queued after GitHub Actions stalled.
const stalledJobs = [
  { ...runJob(null, "static", 11), status: "queued" },
  { ...runJob(null, "test (rest)", 12), status: "queued" },
  runJob("success", "test (web)", 13),
  runJob("failure", "ci", 14),
];

const jobFields = ({ id, name, status, conclusion, failed }: WorkflowJob) => ({
  id,
  name,
  status,
  conclusion,
  failed,
});

it.effect("reports the jobs of the latest attempt of a failed run and of a running run", () =>
  Effect.gen(function* () {
    const { failed, running } = yield* (yield* GitHubChecks).workflowRuns(repository, head);
    const stalled = [
      { id: 11, name: "static", status: "queued", conclusion: Option.none(), failed: false },
      { id: 12, name: "test (rest)", status: "queued", conclusion: Option.none(), failed: false },
      {
        id: 13,
        name: "test (web)",
        status: "completed",
        conclusion: Option.some("success"),
        failed: false,
      },
      { id: 14, name: "ci", status: "completed", conclusion: Option.some("failure"), failed: true },
    ];
    assert.deepStrictEqual(
      failed.map(({ id, conclusion, jobs }) => ({ id, conclusion, jobs: jobs.map(jobFields) })),
      [{ id: 43098104121, conclusion: "failure", jobs: stalled }],
    );
    assert.deepStrictEqual(
      running.map(({ id, status, jobs }) => ({ id, status, jobs: jobs.map(jobFields) })),
      [
        { id: 43098104122, status: "in_progress", jobs: stalled },
        { id: 43097310882, status: "queued", jobs: [] },
      ],
    );
    assert.strictEqual(
      running[0]?.url,
      `https://github.com/${repository}/actions/runs/43098104122`,
    );
  }).pipe(
    Effect.provide(
      withClient((url) => {
        if (url.includes("/runs/43098104121/jobs") || url.includes("/runs/43098104122/jobs"))
          // Without `filter=latest`, GitHub adds the jobs of earlier attempts, such as a failed
          // `test (web)` from attempt 1.
          return url.includes("filter=latest")
            ? json({ total_count: 4, jobs: stalledJobs })
            : json({
                total_count: 5,
                jobs: [runJob("failure", "test (web)", 3), ...stalledJobs],
              });
        if (url.includes("/jobs")) return json({ total_count: 0, jobs: [] });
        return json({
          total_count: 3,
          workflow_runs: [
            workflowRun(43098104121, {
              name: "CI",
              workflow: 1,
              number: 9,
              conclusion: "failure",
            }),
            workflowRun(43098104122, {
              name: "Worker image",
              workflow: 3,
              number: 4,
              conclusion: null,
            }),
            {
              ...workflowRun(43097310882, {
                name: "Docs",
                workflow: 2,
                number: 3,
                conclusion: null,
              }),
              status: "queued",
            },
          ],
        });
      }),
    ),
  ),
);

const workflowFile = `
on: pull_request
jobs:
  static: { runs-on: ubuntu-latest }
  test:
    name: test (\${{ matrix.leg }})
    strategy: { matrix: { leg: [engine] } }
  test-changes: { runs-on: ubuntu-latest }
  flake: { needs: static, strategy: { matrix: { include: [] } } }
  macos: { needs: [test-changes], uses: ./.github/workflows/macos.yml }
  ci:
    if: always()
    needs: [test, flake, macos]
`;
const canceledRunJobs = [
  runJob("success", "static", 20),
  runJob("cancelled", "test (engine)", 21),
  runJob("success", "test-changes", 22),
  // GitHub cuts long job names short.
  runJob("cancelled", "flake (web, mcr.microsoft.com/playwright:v1.65.2-noble@sha256:d25b...", 23),
  runJob("success", "macos / build", 24),
  runJob("cancelled", "watchdog", 25),
  runJob("failure", "ci", 26),
];
const withCanceledRun = (file: () => Response) => {
  const requested: Array<string> = [];
  const layer = withClient((url) => {
    if (url.includes("/contents/")) {
      requested.push(url);
      return file();
    }
    return url.includes("/jobs")
      ? json({ total_count: canceledRunJobs.length, jobs: canceledRunJobs })
      : json({
          total_count: 1,
          workflow_runs: [
            {
              ...workflowRun(51730635719, {
                name: "CI",
                workflow: 1,
                number: 9,
                conclusion: "cancelled",
              }),
              path: ".github/workflows/ci.yml@refs/heads/main",
            },
          ],
        });
  });
  return { requested, layer };
};

it.effect("tells canceled jobs from failed ones and names the jobs that each one needs", () => {
  const { requested, layer } = withCanceledRun(() => new Response(workflowFile));
  return Effect.gen(function* () {
    const { failed } = yield* (yield* GitHubChecks).workflowRuns(repository, head);
    assert.deepStrictEqual(
      failed[0]?.jobs.map(({ id, failed, canceled, needs }) => ({ id, failed, canceled, needs })),
      [
        { id: 20, failed: false, canceled: false, needs: [] },
        { id: 21, failed: false, canceled: true, needs: [] },
        { id: 22, failed: false, canceled: false, needs: [] },
        { id: 23, failed: false, canceled: true, needs: [20] },
        { id: 24, failed: false, canceled: false, needs: [22] },
        { id: 25, failed: false, canceled: true, needs: [] },
        { id: 26, failed: true, canceled: false, needs: [21, 23, 24] },
      ],
    );
    assert.deepStrictEqual(requested, [
      `https://api.github.com/repos/${repository}/contents/.github/workflows/ci.yml?ref=${head}`,
    ]);
  }).pipe(Effect.provide(layer));
});

it.effect.each([
  { case: "missing", file: () => new Response("{}", { status: 404 }) },
  { case: "invalid", file: () => new Response("jobs: [") },
])("reports the jobs of a run without their needs when its workflow file is $case", ({ file }) =>
  Effect.gen(function* () {
    const { failed } = yield* (yield* GitHubChecks).workflowRuns(repository, head);
    assert.deepStrictEqual(
      failed[0]?.jobs.map(({ id, needs }) => ({ id, needs })),
      canceledRunJobs.map(({ id }) => ({ id, needs: [] })),
    );
  }).pipe(Effect.provide(withCanceledRun(file).layer)),
);
