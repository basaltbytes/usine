import { Effect, Schema } from "effect";
import type { HttpClientResponse } from "effect/http";
import { parse } from "yaml";
import type { GitHubError } from "../error.ts";
import { invalidResponse } from "../http.ts";

const JobDefinition = Schema.Struct({
  name: Schema.optionalKey(Schema.String),
  needs: Schema.optionalKey(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
  strategy: Schema.optionalKey(Schema.Unknown),
  uses: Schema.optionalKey(Schema.String),
});
const WorkflowFile = Schema.Struct({ jobs: Schema.Record(Schema.String, JobDefinition) });
type WorkflowFile = typeof WorkflowFile.Type;
const decodeWorkflowFile = Schema.decodeUnknownEffect(WorkflowFile);

interface NamedJob {
  readonly id: number;
  readonly name: string;
}

/** The IDs of the jobs that each job of a run needs, by job ID. */
type JobNeeds = ReadonlyMap<number, ReadonlyArray<number>>;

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

/** Returns the key of the only definition that can give `jobName`, preferring an exact name. */
const definitionKey = ({ jobs }: WorkflowFile, jobName: string): string | undefined => {
  const definitions = Object.entries(jobs);
  const exact = definitions.filter(([key, { name = key }]) => name === jobName);
  const candidates =
    exact.length > 0
      ? exact
      : definitions.filter(([key, definition]) => canName(key, definition, jobName));
  return candidates.length === 1 ? candidates[0]?.[0] : undefined;
};

const resolveNeeds = (file: WorkflowFile, jobs: ReadonlyArray<NamedJob>): JobNeeds => {
  const keyed = jobs.map(({ id, name }) => ({ id, key: definitionKey(file, name) }));
  return new Map(
    keyed.map(({ id, key }) => {
      const needs = key === undefined ? undefined : file.jobs[key]?.needs;
      const keys = new Set([needs ?? []].flat());
      return [
        id,
        keyed.filter(({ key }) => key !== undefined && keys.has(key)).map(({ id }) => id),
      ];
    }),
  );
};

/**
 * Reads the workflow file at `url` and returns which of `jobs` each of them needs. The jobs API
 * doesn't report `needs`. A job that matches no definition, or several, needs none. If the file
 * can't be read or parsed, logs a warning and returns no needs; a rate limit still fails.
 */
export const readJobNeeds = Effect.fn("GitHubChecks.readJobNeeds")(function* <R>(
  read: Effect.Effect<HttpClientResponse.HttpClientResponse, GitHubError, R>,
  url: string,
  jobs: ReadonlyArray<NamedJob>,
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
