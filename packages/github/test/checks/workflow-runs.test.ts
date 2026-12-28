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

const gateSteps = `
    steps:
      - name: Require successful jobs
        env: { RESULTS: "\${{ toJSON(needs) }}" }
        run: echo "$RESULTS" | jq -e 'all(.[]; .result == "success")'`;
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
    needs: [test, flake, macos]${gateSteps}
`;
const failedAt = (id: number, name: string, ...steps: ReadonlyArray<string>) => ({
  ...runJob("failure", name, id),
  steps: [
    { name: "Set up job", conclusion: "success" },
    ...steps.map((step) => ({ name: step, conclusion: "failure" })),
  ],
});
const failedGate = (id: number, name = "ci") => failedAt(id, name, "Require successful jobs");
const queued = (id: number, name: string) => ({ ...runJob(null, name, id), status: "queued" });
const canceledRunJobs = [
  runJob("success", "static", 20),
  runJob("cancelled", "test (engine)", 21),
  runJob("success", "test-changes", 22),
  // GitHub cuts long job names short.
  runJob("cancelled", "flake (web, mcr.microsoft.com/playwright:v1.65.2-noble@sha256:d25b...", 23),
  runJob("success", "macos / build", 24),
  runJob("cancelled", "watchdog", 25),
  failedGate(26),
];
const stalledRunJobs = canceledRunJobs.map((job) =>
  job.conclusion === "cancelled" ? queued(job.id, job.name) : job,
);
const withRun = (
  file: () => Response,
  jobs: ReadonlyArray<ReturnType<typeof runJob>> = canceledRunJobs,
  conclusion: string | null = "cancelled",
) => {
  const requested: Array<string> = [];
  const layer = withClient((url, _method, accept) => {
    if (url.includes("/contents/")) {
      requested.push(url);
      // GitHub wraps the file in JSON unless the request asks for its raw content.
      return accept === "application/vnd.github.raw+json"
        ? file()
        : json({ encoding: "base64", content: "" });
    }
    return url.includes("/jobs")
      ? json({ total_count: jobs.length, jobs })
      : json({
          total_count: 1,
          workflow_runs: [
            {
              ...workflowRun(51730635719, { name: "CI", workflow: 1, number: 9, conclusion }),
              path: ".github/workflows/ci.yml@refs/heads/main",
            },
          ],
        });
  });
  return { requested, layer };
};
const readJobs = Effect.gen(function* () {
  const { failed, running } = yield* (yield* GitHubChecks).workflowRuns(repository, head);
  return [...failed, ...running].flatMap(({ jobs }) => jobs);
});
const needsById = (jobs: ReadonlyArray<WorkflowJob>) =>
  Object.fromEntries(jobs.map(({ id, needs }) => [id, needs.map(Number)]));

it.effect.each([
  { state: "canceled", jobs: canceledRunJobs, conclusion: "cancelled" },
  { state: "stalled", jobs: stalledRunJobs, conclusion: "failure" },
  { state: "running", jobs: stalledRunJobs, conclusion: null },
])("names the jobs that each job of a $state run needs", ({ state, jobs, conclusion }) => {
  const { requested, layer } = withRun(() => new Response(workflowFile), jobs, conclusion);
  return Effect.gen(function* () {
    const read = yield* readJobs;
    const canceled = state === "canceled" ? [21, 23, 25] : [];
    assert.deepStrictEqual(
      read.flatMap(({ id, canceled }) => (canceled ? [Number(id)] : [])),
      canceled,
    );
    assert.deepStrictEqual(
      read.flatMap(({ id, failed }) => (failed ? [Number(id)] : [])),
      [26],
    );
    assert.deepStrictEqual(needsById(read), {
      20: [],
      21: [],
      22: [],
      23: [20],
      24: [22],
      25: [],
      26: [21, 23, 24],
    });
    assert.deepStrictEqual(requested, [
      `https://api.github.com/repos/${repository}/contents/.github/workflows/ci.yml?ref=${head}`,
    ]);
  }).pipe(Effect.provide(layer));
});

it.effect.each([
  { case: "a failed job and no canceled or unfinished one", others: "success" },
  { case: "a canceled job and no failed one", others: "cancelled" },
])("doesn't read the workflow file of a run with $case", ({ others }) => {
  const { requested, layer } = withRun(
    () => new Response(workflowFile),
    others === "success"
      ? [runJob("success", "static", 20), failedGate(26)]
      : [runJob("cancelled", "static", 20), runJob("success", "ci", 26)],
  );
  return Effect.gen(function* () {
    assert.strictEqual((yield* readJobs).length, 2);
    assert.deepStrictEqual(requested, []);
  }).pipe(Effect.provide(layer));
});

it.effect.each([
  { case: "missing", file: () => new Response("{}", { status: 404 }) },
  { case: "invalid", file: () => new Response("jobs: [") },
])("reports the jobs of a run without their needs when its workflow file is $case", ({ file }) =>
  Effect.gen(function* () {
    const jobs = yield* readJobs;
    assert.deepStrictEqual(
      needsById(jobs),
      Object.fromEntries(canceledRunJobs.map(({ id }) => [id, []])),
    );
    assert.isFalse(jobs.some(({ failedOnNeeds }) => failedOnNeeds));
  }).pipe(Effect.provide(withRun(file).layer)),
);

// Without the needs, a gate job would start a fix that the next poll could have ruled out.
it.effect("a rate limit on the workflow file fails the read", () =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(readJobs);
    assert.strictEqual(error._tag, "GitHubRateLimitError");
  }).pipe(
    Effect.provide(
      withRun(() => new Response("{}", { status: 429, headers: { "retry-after": "60" } })).layer,
    ),
  ),
);

it.effect.each([
  {
    case: "a matrix job that expands to the name of another job",
    definitions: `
  test: { needs: windows }
  legs: { name: "\${{ matrix.job }}", needs: windows, strategy: { matrix: { job: [test] } } }`,
    jobs: [runJob("skipped", "test", 2), failedGate(3, "test")],
    needs: { 2: [], 3: [] },
  },
  {
    case: "two jobs that match the definition of a single job",
    definitions: `
  test: { needs: windows }`,
    jobs: [runJob("skipped", "test", 2), failedGate(3, "test")],
    needs: { 2: [], 3: [] },
  },
  {
    case: "a name that two expressions can give",
    definitions: `
  unit: { name: "test \${{ matrix.a }}", needs: windows, strategy: {} }
  e2e: { name: "test \${{ matrix.b }}", strategy: {} }`,
    jobs: [failedGate(2, "test web")],
    needs: { 2: [] },
  },
  {
    case: "names that differ only after their expression",
    definitions: `
  unit: { name: "\${{ matrix.os }} unit", needs: windows, strategy: {} }
  e2e: { name: "\${{ matrix.os }} e2e", needs: unit, strategy: {} }`,
    jobs: [runJob("skipped", "linux unit", 2), failedGate(3, "linux e2e")],
    needs: { 2: [1], 3: [2] },
  },
  {
    case: "a name cut short before the text after its expression",
    definitions: `
  flake: { name: "flake \${{ matrix.image }} tests", needs: windows, strategy: {} }`,
    jobs: [failedGate(2, "flake mcr.microsoft.com/playwright:v1.65.2-noble@sha256:d25b...")],
    needs: { 2: [1] },
  },
])("matches $case to the workflow file", ({ definitions, jobs, needs }) =>
  Effect.gen(function* () {
    const read = yield* readJobs.pipe(Effect.map(needsById));
    assert.deepStrictEqual(read, { 1: [], ...needs });
  }).pipe(
    Effect.provide(
      withRun(
        () => new Response(`jobs:\n  windows: { runs-on: windows-latest }${definitions}\n`),
        [runJob("cancelled", "windows", 1), ...jobs],
      ).layer,
    ),
  ),
);

const always = "always()";
it.effect.each([
  {
    case: "a step that receives every result",
    steps: `[{ name: Check, env: { R: "\${{ toJSON(needs) }}" }, run: ./check.sh }]`,
    failed: ["Check"],
    expected: true,
  },
  {
    case: "an unnamed step whose script reads one result",
    steps: `[{ run: "test \${{ needs.windows.result }} = success\\necho passed" }]`,
    failed: ["Run test ${{ needs.windows.result }} = success"],
    expected: true,
  },
  {
    case: "an unnamed action that receives the results",
    steps: `[{ uses: re-actors/alls-green@v1, with: { jobs: "\${{ toJSON(needs) }}" } }]`,
    failed: ["Run re-actors/alls-green@v1"],
    expected: true,
  },
  {
    case: "a step that only exits under a condition on the results",
    steps: `[{ if: "contains(needs.*.result, 'cancelled')", run: "echo canceled >&2\\nexit 1" }]`,
    failed: ["Run echo canceled >&2"],
    expected: true,
  },
  {
    case: "a step that only exits in a job with a condition on the results",
    condition: "contains(needs.*.result, 'cancelled')",
    steps: `[{ run: exit 1 }]`,
    failed: ["Run exit 1"],
    expected: true,
  },
  {
    case: "a test step in a job that always runs",
    steps: `[{ run: npm test }]`,
    failed: ["Run npm test"],
    expected: false,
  },
  {
    case: "a test step under a condition on the results",
    steps: `[{ if: "needs.build.result == 'success'", run: "echo start & npm test" }]`,
    failed: ["Run echo start & npm test"],
    expected: false,
  },
  {
    case: "a test step that receives an output of a needed job",
    steps: `[{ run: npm test, env: { V: "\${{ needs.build.outputs.result }}" } }]`,
    failed: ["Run npm test"],
    expected: false,
  },
  {
    case: "a test step after a step that checks the results",
    steps: `[{ name: Check, run: "echo \${{ needs.build.result }}" }, { run: npm test }]`,
    failed: ["Run npm test"],
    expected: false,
  },
  {
    case: "a failed test step beside a failed step that checks the results",
    steps: `[{ run: npm test }, { name: Check, run: "echo \${{ needs.build.result }}" }]`,
    failed: ["Run npm test", "Check"],
    expected: false,
  },
  {
    case: "a step that the file doesn't define",
    steps: `[{ name: Check, run: "echo \${{ needs.build.result }}" }]`,
    failed: ["Set up job"],
    expected: false,
  },
  {
    case: "no failed step",
    steps: `[{ name: Check, run: "echo \${{ needs.build.result }}" }]`,
    failed: [],
    expected: false,
  },
])("$case makes failedOnNeeds $expected", ({ condition = always, steps, failed, expected }) =>
  Effect.gen(function* () {
    const gate = (yield* readJobs).find(({ name }) => name === "ci");
    assert(gate !== undefined);
    assert.deepStrictEqual(gate.needs.map(Number), [1, 2]);
    assert.strictEqual(gate.failedOnNeeds, expected);
  }).pipe(
    Effect.provide(
      withRun(
        () =>
          new Response(
            `jobs:\n  windows: {}\n  build: {}\n  ci: { if: "${condition}", needs: [windows, build], steps: ${steps} }\n`,
          ),
        [
          runJob("cancelled", "windows", 1),
          runJob("success", "build", 2),
          failedAt(3, "ci", ...failed),
        ],
      ).layer,
    ),
  ),
);
