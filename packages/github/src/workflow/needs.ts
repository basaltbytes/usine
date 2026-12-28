import { Clock, DateTime, Effect, Option, Schema } from "effect";
import type { HttpClientResponse } from "effect/http";
import { parse } from "yaml";
import type { GitHubError } from "../error.ts";
import { invalidResponse } from "../http.ts";
import type { WorkflowJob, WorkflowJobId } from "./runs.ts";

const JobDefinition = Schema.Struct({
  name: Schema.optionalKey(Schema.String),
  needs: Schema.optionalKey(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
  strategy: Schema.optionalKey(Schema.Unknown),
  uses: Schema.optionalKey(Schema.String),
});
const WorkflowFile = Schema.Struct({ jobs: Schema.Record(Schema.String, JobDefinition) });
type WorkflowFile = typeof WorkflowFile.Type;
const decodeWorkflowFile = Schema.decodeUnknownEffect(WorkflowFile);

/** The IDs of the jobs that each job of a run needs, by job ID. */
type JobNeeds = ReadonlyMap<WorkflowJobId, ReadonlyArray<WorkflowJobId>>;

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

const resolveNeeds = (file: WorkflowFile, jobs: ReadonlyArray<WorkflowJob>): JobNeeds => {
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
      return [job.id, matched.filter(({ key }) => keys.has(key)).map(({ job }) => job.id)];
    }),
  );
};

/**
 * Reads the workflow file at `url` and returns which of `jobs` each of them needs. The jobs API
 * doesn't report `needs`. Leaves out a job that matches no definition or several, and jobs that match
 * the same definition of a single job. If the file can't be read by `deadline` or can't be parsed,
 * logs a warning and returns no needs; a rate limit still fails. Sends no request once `deadline` has
 * passed.
 */
export const readJobNeeds = Effect.fn("GitHubChecks.readJobNeeds")(function* <R>(
  read: Effect.Effect<HttpClientResponse.HttpClientResponse, GitHubError, R>,
  url: string,
  jobs: ReadonlyArray<WorkflowJob>,
  deadline: Option.Option<DateTime.Utc>,
) {
  yield* Effect.annotateCurrentSpan({ url });
  const now = yield* Clock.currentTimeMillis;
  const remaining = Option.map(deadline, (deadline) => DateTime.toEpochMillis(deadline) - now);
  if (Option.exists(remaining, (milliseconds) => milliseconds <= 0)) {
    yield* Effect.logWarning(
      "Workflow file reads reached their deadline; no canceled or unfinished job explains a failed one",
      { url },
    );
    return new Map() satisfies JobNeeds;
  }
  const source = read.pipe(Effect.flatMap((response) => response.text));
  return yield* Option.match(remaining, {
    onNone: () => source,
    onSome: (milliseconds) => Effect.timeout(source, milliseconds),
  }).pipe(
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
