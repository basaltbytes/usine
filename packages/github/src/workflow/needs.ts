import { jsonKey } from "@usine/core/json-key";
import { Effect, Schema } from "effect";
import type { HttpClientResponse } from "effect/http";
import { parse } from "yaml";
import type { GitHubError } from "../error.ts";
import { FAILED_CONCLUSIONS } from "../actions-log.ts";
import { invalidResponse } from "../http.ts";
import type { WorkflowJob, WorkflowJobId } from "./runs.ts";

const StepDefinition = Schema.Struct({
  name: Schema.optionalKey(Schema.String),
  if: Schema.optionalKey(Schema.Unknown),
  run: Schema.optionalKey(Schema.String),
  uses: Schema.optionalKey(Schema.String),
  env: Schema.optionalKey(Schema.Unknown),
  with: Schema.optionalKey(Schema.Unknown),
});
const JobDefinition = Schema.Struct({
  name: Schema.optionalKey(Schema.String),
  if: Schema.optionalKey(Schema.Unknown),
  needs: Schema.optionalKey(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
  strategy: Schema.optionalKey(Schema.Unknown),
  uses: Schema.optionalKey(Schema.String),
  steps: StepDefinition.pipe(Schema.Array, Schema.optionalKey),
});
const WorkflowFile = Schema.Struct({ jobs: Schema.Record(Schema.String, JobDefinition) });
type WorkflowFile = typeof WorkflowFile.Type;
const decodeWorkflowFile = Schema.decodeUnknownEffect(WorkflowFile);

interface ReportedJob {
  readonly id: WorkflowJobId;
  readonly name: string;
  readonly steps?: ReadonlyArray<{ readonly name: string; readonly conclusion: string | null }>;
}

/** What the workflow file says about the jobs of a run, by job ID. */
type JobNeeds = ReadonlyMap<WorkflowJobId, Pick<WorkflowJob, "needs" | "failedOnNeeds">>;

const GITHUB_NAME_ELLIPSIS = "...";

/**
 * Returns whether GitHub can give `jobName` to a job of the definition `key`. GitHub adds the matrix
 * values to a name without expressions, adds the called job's name to that of a reusable workflow,
 * and cuts a long name short.
 */
const canName = (
  key: string,
  { name = key, strategy, uses }: typeof JobDefinition.Type,
  jobName: string,
) => {
  const expression = name.indexOf("${{");
  if (expression === -1)
    return (
      jobName === name ||
      (strategy !== undefined && jobName.startsWith(`${name} (`)) ||
      (uses !== undefined && jobName.startsWith(`${name} / `))
    );
  return (
    jobName.startsWith(name.slice(0, expression)) &&
    (uses !== undefined ||
      jobName.endsWith(GITHUB_NAME_ELLIPSIS) ||
      jobName.endsWith(name.slice(name.lastIndexOf("}}") + 2)))
  );
};

/** Returns the key of the only definition that can give `jobName`. */
const definitionKey = ({ jobs }: WorkflowFile, jobName: string): string | undefined => {
  const [candidate, ...others] = Object.entries(jobs).filter(([key, definition]) =>
    canName(key, definition, jobName),
  );
  return others.length === 0 ? candidate?.[0] : undefined;
};

// `needs.build.result`, `needs['build'].result`, `needs.*.result`, `toJSON(needs)`, or
// `toJSON(needs.build)`.
const NEEDED_JOB = String.raw`(?<![\w.-])needs(?:\.(?:\*|[\w-]+)|\[[^\]]+\])`;
const NEEDS_RESULT = new RegExp(
  String.raw`${NEEDED_JOB}\.result\b|\btoJSON\(\s*(?:needs|${NEEDED_JOB})\s*\)`,
  "iu",
);

/** Returns whether `run` can only print messages and exit with an error. */
const onlyFails = (run: string) =>
  !/\$\(|`/u.test(run) &&
  run
    .split(/[\n;|]|&(?!\d)/u)
    .every((command) => /^\s*(?:$|#|(?:echo|printf|false)\b|exit\s+[1-9])/u.test(command));

/**
 * Returns whether a failure of `step` reports the results of the jobs that its job needs: the step
 * receives those results, or it only exits with an error under a condition on them.
 */
const checksNeeds = (
  job: typeof JobDefinition.Type,
  { if: condition, run, env, with: inputs }: typeof StepDefinition.Type,
) =>
  NEEDS_RESULT.test(jsonKey([run, env, inputs])) ||
  (run !== undefined && onlyFails(run) && NEEDS_RESULT.test(jsonKey([job.if, condition])));

/** Returns the name that GitHub reports for a step. */
const stepName = ({ name, run, uses }: typeof StepDefinition.Type) =>
  name ?? `Run ${run?.trim().split("\n")[0]?.trimEnd() ?? uses}`;

/** Returns whether steps of `job` failed, and each of them checks the results of needed jobs. */
const failedOnNeeds = (job: typeof JobDefinition.Type, { steps = [] }: ReportedJob) => {
  const failed = steps.filter(
    ({ conclusion }) => conclusion !== null && FAILED_CONCLUSIONS.has(conclusion),
  );
  return (
    failed.length > 0 &&
    failed.every(({ name }) => {
      const definitions = (job.steps ?? []).filter((step) => stepName(step) === name);
      return definitions.length > 0 && definitions.every((step) => checksNeeds(job, step));
    })
  );
};

const resolveNeeds = (file: WorkflowFile, jobs: ReadonlyArray<ReportedJob>): JobNeeds => {
  const candidates = jobs.map((job) => ({ job, key: definitionKey(file, job.name) }));
  const matched = candidates.flatMap(({ job, key }) => {
    const definition = key === undefined ? undefined : file.jobs[key];
    if (key === undefined || definition === undefined) return [];
    // Only a matrix or a reusable workflow gives a run several jobs of one definition.
    const single = definition.strategy === undefined && definition.uses === undefined;
    return single && candidates.filter((other) => other.key === key).length > 1
      ? []
      : [{ job, key, definition }];
  });
  return new Map(
    matched.map(({ job, definition }) => {
      const keys = new Set([definition.needs ?? []].flat());
      return [
        job.id,
        {
          needs: matched.filter(({ key }) => keys.has(key)).map(({ job }) => job.id),
          failedOnNeeds: failedOnNeeds(definition, job),
        },
      ];
    }),
  );
};

/**
 * Reads the workflow file at `url` and returns which of `jobs` each of them needs, and whether it
 * failed because of their results. The jobs API doesn't report `needs`. Leaves out a job that
 * matches no definition or several, and jobs that match the same definition of a single job. If the
 * file can't be read or parsed, logs a warning and returns no needs; a rate limit still fails.
 */
export const readJobNeeds = Effect.fn("GitHubChecks.readJobNeeds")(function* <R>(
  read: Effect.Effect<HttpClientResponse.HttpClientResponse, GitHubError, R>,
  url: string,
  jobs: ReadonlyArray<ReportedJob>,
) {
  yield* Effect.annotateCurrentSpan({ url });
  return yield* read.pipe(
    Effect.flatMap((response) => response.text),
    Effect.flatMap((source) =>
      Effect.try({
        try: () => decodeWorkflowFile(parse(source, { logLevel: "error" })),
        catch: () => invalidResponse("read-ci-checks", "The workflow file isn't valid YAML"),
      }).pipe(Effect.flatten),
    ),
    Effect.map((file) => resolveNeeds(file, jobs)),
    Effect.catchIf(
      (error) => error._tag !== "GitHubRateLimitError",
      (error) =>
        Effect.logWarning(
          "Workflow file unreadable; no canceled or unfinished job explains a failed one",
          { url, errorTag: error._tag, message: error.message },
        ).pipe(Effect.as<JobNeeds>(new Map())),
    ),
  );
});
