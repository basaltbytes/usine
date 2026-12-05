import { ItemNumber } from "@usine/core/item";
import { CommitSha, RepositoryName, splitRepositoryName } from "@usine/core/repository";
import {
  type Brand,
  Clock,
  Context,
  DateTime,
  Duration,
  Effect,
  Layer,
  Option,
  Result,
  Schema,
} from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { type AppSlug, GitHubApp } from "./github-app.ts";
import { type GitHubAppError, isRefusal } from "./error.ts";
import { queryGraphql } from "./graphql.ts";
import type { InstallationToken } from "./installation.ts";
import { retryTransientRequest } from "./retry.ts";
import { API_ROOT, authorized, invalidResponse, statusError, transportError } from "./http.ts";
import { ActionsJob, FAILED_CONCLUSIONS, failedStepsExcerpt } from "./actions-log.ts";

/**
 * The current PR head, whether the PR is open, and its CI state, including conflicts that prevent
 * checks from starting.
 */
export class CheckSnapshot extends Schema.Class<
  CheckSnapshot,
  Brand.Brand<"@usine/github/checks/CheckSnapshot">
>("CheckSnapshot")({
  head: CommitSha,
  pullRequestState: Schema.Literals(["open", "closed", "merged"]),
  state: Schema.Literals(["pending", "success", "failure", "conflict"]),
}) {}

const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0));

/** A GitHub Actions job, by the ID of its workflow run and its own job ID. */
export class ActionsJobRef extends Schema.Class<
  ActionsJobRef,
  Brand.Brand<"@usine/github/checks/ActionsJobRef">
>("ActionsJobRef")({
  runId: PositiveInt,
  jobId: PositiveInt,
}) {}

/** A failed check run or commit status on a head. */
export class FailedCheck extends Schema.Class<
  FailedCheck,
  Brand.Brand<"@usine/github/checks/FailedCheck">
>("FailedCheck")({
  name: Schema.NonEmptyString,
  /** The Actions job behind a check run, or `None` for a commit status or another app's check. */
  actionsJob: Schema.Option(ActionsJobRef).pipe(Schema.withConstructorDefault(Effect.succeedNone)),
}) {}

/** A check run or commit status on a head that hasn't completed. */
export class UnfinishedCheck extends Schema.Class<
  UnfinishedCheck,
  Brand.Brand<"@usine/github/checks/UnfinishedCheck">
>("UnfinishedCheck")({
  name: Schema.NonEmptyString,
  /** The Actions job behind a check run, or `None` for a commit status or another app's check. */
  actionsJob: Schema.Option(ActionsJobRef).pipe(Schema.withConstructorDefault(Effect.succeedNone)),
}) {}

/** Failed checks and a bounded log excerpt for a fix attempt. */
export class CheckFailureEvidence extends Schema.Class<
  CheckFailureEvidence,
  Brand.Brand<"@usine/github/checks/CheckFailureEvidence">
>("CheckFailureEvidence")({
  checks: Schema.Array(FailedCheck),
  excerpt: Schema.String.check(Schema.isMaxLength(12000)),
}) {
  /** The names of the failed checks. */
  get jobs(): ReadonlyArray<string> {
    return this.checks.map(({ name }) => name);
  }
}

/** A check run or legacy commit status on a head that has not completed. */
export class PendingCheck extends Schema.Class<
  PendingCheck,
  Brand.Brand<"@usine/github/checks/PendingCheck">
>("PendingCheck")({
  name: Schema.NonEmptyString,
  status: Schema.NonEmptyString,
  startedAt: Schema.Option(Schema.DateTimeUtc),
  elapsedMilliseconds: Schema.Option(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
  previousDurationMilliseconds: Schema.Option(
    Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  ),
}) {}

/** The pending checks on a head, running jobs first, and the number of checks beyond the first ten. */
export class PendingCheckReport extends Schema.Class<
  PendingCheckReport,
  Brand.Brand<"@usine/github/checks/PendingCheckReport">
>("PendingCheckReport")({
  checks: Schema.Array(PendingCheck).check(Schema.isMaxLength(10)),
  omitted: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
}) {}

/** A job in the latest attempt of a workflow run. */
export class WorkflowJob extends Schema.Class<
  WorkflowJob,
  Brand.Brand<"@usine/github/checks/WorkflowJob">
>("WorkflowJob")({
  id: PositiveInt,
  name: Schema.NonEmptyString,
  /** The job's status, such as `queued`, `waiting`, `in_progress`, or `completed`. */
  status: Schema.NonEmptyString,
  /** The job's conclusion, or `None` until it completes. */
  conclusion: Schema.Option(Schema.NonEmptyString).pipe(
    Schema.withConstructorDefault(Effect.succeedNone),
  ),
}) {
  /** Whether the job concluded as failed, such as `failure`, `timed_out`, or `cancelled`. */
  get failed(): boolean {
    return Option.exists(this.conclusion, (conclusion) => FAILED_CONCLUSIONS.has(conclusion));
  }
}

const WorkflowJobs = Schema.Array(WorkflowJob).pipe(
  Schema.withConstructorDefault(Effect.succeed<ReadonlyArray<WorkflowJob>>([])),
);

/** The latest run of a workflow on a head that concluded `failure` or `cancelled`. */
export class FailedWorkflowRun extends Schema.Class<
  FailedWorkflowRun,
  Brand.Brand<"@usine/github/checks/FailedWorkflowRun">
>("FailedWorkflowRun")({
  id: PositiveInt,
  workflow: Schema.NonEmptyString,
  conclusion: Schema.Literals(["failure", "cancelled"]),
  url: Schema.NonEmptyString,
  /** The jobs of the run's latest attempt; empty for a run whose jobs Actions never created. */
  jobs: WorkflowJobs,
}) {}

/** The latest run of a workflow on a head that has not concluded yet. */
export class RunningWorkflowRun extends Schema.Class<
  RunningWorkflowRun,
  Brand.Brand<"@usine/github/checks/RunningWorkflowRun">
>("RunningWorkflowRun")({
  id: PositiveInt,
  workflow: Schema.NonEmptyString,
  status: Schema.NonEmptyString,
  url: Schema.NonEmptyString,
  /** The jobs of the run's latest attempt, which can lack jobs of an earlier attempt. */
  jobs: WorkflowJobs,
}) {}

/** The latest workflow runs on a head that failed, were canceled, or have not concluded. */
export class HeadWorkflowRunState extends Schema.Class<
  HeadWorkflowRunState,
  Brand.Brand<"@usine/github/checks/HeadWorkflowRunState">
>("HeadWorkflowRunState")({
  failed: Schema.Array(FailedWorkflowRun),
  running: Schema.Array(RunningWorkflowRun),
}) {}

const ROLLUP_CONTEXT_LIMIT = 100;
const RollupContext = Schema.Union([
  Schema.Struct({
    __typename: Schema.Literal("CheckRun"),
    status: Schema.String,
    conclusion: Schema.NullOr(Schema.String),
    checkSuite: Schema.NullOr(
      Schema.Struct({ app: Schema.NullOr(Schema.Struct({ slug: Schema.String })) }),
    ),
  }),
  Schema.Struct({ __typename: Schema.Literal("StatusContext"), state: Schema.String }),
]);
type RollupContext = typeof RollupContext.Type;

/** Returns whether `context` is a check run that the App `slug` posted. */
const postedBy = (slug: AppSlug) => (context: RollupContext | null) =>
  context?.__typename === "CheckRun" && context.checkSuite?.app?.slug === slug;

/**
 * Returns the rollup state of `contexts` in GitHub's terms: `FAILURE` when one failed, else
 * `PENDING` when one hasn't completed, else `SUCCESS`, or `undefined` without a context.
 */
const rollupState = (contexts: ReadonlyArray<RollupContext>): string | undefined => {
  if (contexts.length === 0) return undefined;
  const states = contexts.map((context) => {
    if (context.__typename === "StatusContext")
      return context.state === "ERROR" || context.state === "FAILURE"
        ? "FAILURE"
        : context.state === "SUCCESS"
          ? "SUCCESS"
          : "PENDING";
    if (context.status !== "COMPLETED") return "PENDING";
    return context.conclusion !== null && FAILED_CONCLUSIONS.has(context.conclusion.toLowerCase())
      ? "FAILURE"
      : "SUCCESS";
  });
  return states.includes("FAILURE")
    ? "FAILURE"
    : states.includes("PENDING")
      ? "PENDING"
      : "SUCCESS";
};

const RollupContexts = Schema.Struct({
  pageInfo: Schema.Struct({ hasNextPage: Schema.Boolean, endCursor: Schema.NullOr(Schema.String) }),
  nodes: RollupContext.pipe(Schema.NullOr, Schema.Array),
});
type RollupContexts = typeof RollupContexts.Type;
const StatusCheckRollup = Schema.Struct({
  state: Schema.String,
  contexts: Schema.optionalKey(RollupContexts),
});
const ROLLUP_CONTEXTS_FIELDS = `pageInfo { hasNextPage endCursor }
          nodes {
            __typename
            ... on CheckRun { status conclusion checkSuite { app { slug } } }
            ... on StatusContext { state }
          }`;

const Head = Schema.Struct({
  repository: Schema.NullOr(
    Schema.Struct({
      pullRequest: Schema.NullOr(
        Schema.Struct({
          state: Schema.Literals(["OPEN", "CLOSED", "MERGED"]),
          headRefOid: CommitSha,
          headRef: Schema.NullOr(
            Schema.Struct({ target: Schema.NullOr(Schema.Struct({ oid: CommitSha })) }),
          ),
          mergeable: Schema.Literals(["MERGEABLE", "CONFLICTING", "UNKNOWN"]),
          statusCheckRollup: Schema.NullOr(StatusCheckRollup),
        }),
      ),
    }),
  ),
});
const HEAD_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      state headRefOid headRef { target { oid } } mergeable
      statusCheckRollup {
        state
        contexts(first: ${ROLLUP_CONTEXT_LIMIT}) {
          ${ROLLUP_CONTEXTS_FIELDS}
        }
      }
    }
  }
}`;
const CommitRollupContexts = Schema.Struct({
  repository: Schema.NullOr(
    Schema.Struct({
      object: Schema.NullOr(
        Schema.Struct({
          statusCheckRollup: Schema.Struct({ contexts: RollupContexts }).pipe(
            Schema.NullOr,
            Schema.optionalKey,
          ),
        }),
      ),
    }),
  ),
});
/** Reads the rollup contexts of a commit after the cursor `after`. */
const ROLLUP_CONTEXTS_QUERY = `query($owner: String!, $name: String!, $head: GitObjectID!, $after: String!) {
  repository(owner: $owner, name: $name) {
    object(oid: $head) {
      ... on Commit {
        statusCheckRollup {
          contexts(first: ${ROLLUP_CONTEXT_LIMIT}, after: $after) {
            ${ROLLUP_CONTEXTS_FIELDS}
          }
        }
      }
    }
  }
}`;
const CheckRunApp = Schema.NullOr(Schema.Struct({ slug: Schema.String }));
const Checks = Schema.Struct({
  total_count: Schema.Int,
  check_runs: Schema.Array(
    Schema.Struct({
      name: Schema.NonEmptyString,
      app: Schema.optionalKey(CheckRunApp),
      conclusion: Schema.NullOr(Schema.String),
      details_url: Schema.NullOr(Schema.String),
      output: Schema.Struct({
        summary: Schema.NullOr(Schema.String),
        text: Schema.NullOr(Schema.String),
      }),
    }),
  ),
});
const Statuses = Schema.Struct({
  statuses: Schema.Array(
    Schema.Struct({
      context: Schema.NonEmptyString,
      state: Schema.String,
      description: Schema.NullOr(Schema.String),
    }),
  ),
});

const PendingCheckRuns = Schema.Struct({
  total_count: Schema.Int,
  check_runs: Schema.Array(
    Schema.Struct({
      name: Schema.NonEmptyString,
      app: Schema.optionalKey(CheckRunApp),
      status: Schema.NonEmptyString,
      started_at: Schema.NullOr(Schema.DateTimeUtcFromString),
      details_url: Schema.NullOr(Schema.String),
    }),
  ),
});
const WorkflowRun = Schema.Struct({
  workflow_id: Schema.Int.check(Schema.isGreaterThan(0)),
  event: Schema.NonEmptyString,
});
const WorkflowRuns = Schema.Struct({
  workflow_runs: Schema.Array(Schema.Struct({ id: Schema.Int.check(Schema.isGreaterThan(0)) })),
});
const CompletedJobs = Schema.Struct({
  total_count: Schema.Int,
  jobs: Schema.Array(
    Schema.Struct({
      id: PositiveInt,
      name: Schema.NonEmptyString,
      status: Schema.String,
      conclusion: Schema.NullOr(Schema.String),
      started_at: Schema.NullOr(Schema.DateTimeUtcFromString),
      completed_at: Schema.NullOr(Schema.DateTimeUtcFromString),
    }),
  ),
});
type CompletedJob = (typeof CompletedJobs.Type)["jobs"][number];
type PendingCheckRun = Omit<(typeof PendingCheckRuns.Type)["check_runs"][number], "app">;

const PENDING_CHECK_LIMIT = 10;
const ACTIONS_JOB_URL = /\/actions\/runs\/(\d+)\/job\/(\d+)(?:\?|$)/u;
const actionsJobRef = (detailsUrl: string | null) => {
  const ids = detailsUrl?.match(ACTIONS_JOB_URL);
  return ids?.[1] === undefined || ids[2] === undefined
    ? Option.none()
    : ActionsJobRef.makeOption({ runId: Number(ids[1]), jobId: Number(ids[2]) });
};
const jobDuration = (job: CompletedJob) =>
  job.started_at !== null && job.completed_at !== null
    ? Option.some(
        Math.max(
          0,
          DateTime.toEpochMillis(job.completed_at) - DateTime.toEpochMillis(job.started_at),
        ),
      )
    : Option.none();

const HeadWorkflowRuns = Schema.Struct({
  total_count: Schema.Int,
  workflow_runs: Schema.Array(
    Schema.Struct({
      id: Schema.Int.check(Schema.isGreaterThan(0)),
      name: Schema.NullOr(Schema.String),
      workflow_id: Schema.Int,
      event: Schema.String,
      run_number: Schema.Int,
      status: Schema.NullOr(Schema.String),
      conclusion: Schema.NullOr(Schema.String),
      html_url: Schema.NonEmptyString,
    }),
  ),
});
type HeadWorkflowRun = (typeof HeadWorkflowRuns.Type)["workflow_runs"][number];

const workflowJob = ({ id, name, status, conclusion }: CompletedJob) =>
  WorkflowJob.make({
    id,
    name,
    status: status === "" ? "unknown" : status,
    conclusion: conclusion === null || conclusion === "" ? Option.none() : Option.some(conclusion),
  });

/** Reads aggregate CI and failure diagnostics without starting an agent. */
export class GitHubChecks extends Context.Service<
  GitHubChecks,
  {
    readonly snapshot: (
      repository: RepositoryName,
      item: ItemNumber,
    ) => Effect.Effect<CheckSnapshot, GitHubAppError>;
    /**
     * Reads the failed check runs on `head`, or its failed commit statuses when no check run
     * failed, with a bounded excerpt of their logs.
     */
    readonly failures: (
      repository: RepositoryName,
      head: CommitSha,
    ) => Effect.Effect<CheckFailureEvidence, GitHubAppError>;
    /** Reads the failed commit statuses on `head`, whether or not a check run failed. */
    readonly failedStatuses: (
      repository: RepositoryName,
      head: CommitSha,
    ) => Effect.Effect<CheckFailureEvidence, GitHubAppError>;
    /**
     * Reads the check runs on `head` that have not completed, or its pending commit statuses
     * when it has no such check run. The report lists running jobs first. For each running
     * Actions job, it adds the job's duration in the latest successful run of the same workflow
     * and event. Duration history reads stop at `historyDeadline` or at a rate limit; jobs
     * without a history read report no previous duration.
     */
    readonly pendingDetails: (
      repository: RepositoryName,
      head: CommitSha,
      historyDeadline: DateTime.Utc,
    ) => Effect.Effect<PendingCheckReport, GitHubAppError>;
    /**
     * Reads every check run on `head` that hasn't completed and every pending commit status on
     * it, without duration history. When GitHub refuses the commit-status read, for example
     * without the `statuses` permission, it reports the check runs alone.
     */
    readonly unfinishedChecks: (
      repository: RepositoryName,
      head: CommitSha,
    ) => Effect.Effect<ReadonlyArray<UnfinishedCheck>, GitHubAppError>;
    /**
     * Reads the latest run of each workflow and event on `head`, with the jobs of its latest
     * attempt. `failed` holds runs that concluded `failure` or `cancelled`. `running` holds runs
     * that have not concluded yet, which can outlast their last created job while the check
     * rollup already reads green, or stay queued when Actions stalls.
     */
    readonly workflowRuns: (
      repository: RepositoryName,
      head: CommitSha,
    ) => Effect.Effect<HeadWorkflowRunState, GitHubAppError>;
  }
>()("@usine/github/checks/GitHubChecks") {
  static readonly layer = Layer.effect(
    GitHubChecks,
    Effect.gen(function* () {
      const app = yield* GitHubApp;
      const http = yield* HttpClient.HttpClient;
      const get = Effect.fn("GitHubChecks.get")(function* (path: string) {
        const token = yield* app.installationToken;
        const response = yield* http
          .execute(HttpClientRequest.get(`${API_ROOT}/${path}`).pipe(authorized(token.value)))
          .pipe(Effect.mapError((error) => transportError("read-ci-checks", error)));
        if (response.status !== 200) {
          const now = yield* Clock.currentTimeMillis;
          return yield* statusError("read-ci-checks", response, now);
        }
        return response;
      }, retryTransientRequest);
      const jobFailure = Effect.fn("GitHubChecks.jobFailure")(function* (
        prefix: string,
        job: string,
        archives: Map<string, Uint8Array>,
      ) {
        yield* Effect.annotateCurrentSpan({ job });
        const metadata = yield* get(`${prefix}/actions/jobs/${job}`);
        const steps = yield* HttpClientResponse.schemaBodyJson(ActionsJob)(metadata).pipe(
          Effect.mapError((error) => invalidResponse("read-ci-checks", error.message)),
        );
        yield* Effect.annotateCurrentSpan({
          actionsRunId: steps.run_id,
          actionsRunAttempt: steps.run_attempt,
        });
        const path = `${prefix}/actions/runs/${steps.run_id}/attempts/${steps.run_attempt}/logs`;
        const output = yield* Effect.gen(function* () {
          let archive = archives.get(path);
          if (archive === undefined) {
            const response = yield* get(path);
            const buffer = yield* response.arrayBuffer.pipe(
              Effect.mapError((error) => invalidResponse("read-ci-checks", error.message)),
            );
            archive = new Uint8Array(buffer);
            archives.set(path, archive);
          }
          const bytes = archive;
          const output = yield* Effect.try({
            try: () => failedStepsExcerpt(steps, { format: "archive", bytes }),
            catch: () => invalidResponse("read-ci-checks", "Invalid Actions log archive"),
          });
          if (output.length === 0)
            return yield* invalidResponse("read-ci-checks", "No failed step logs are available");
          return output;
        }).pipe(
          Effect.catchIf(
            (error) => error._tag !== "GitHubRateLimitError",
            (error) =>
              Effect.gen(function* () {
                yield* Effect.logWarning("CI run archive unavailable; reading completed job log", {
                  job,
                  errorTag: error._tag,
                });
                const response = yield* get(`${prefix}/actions/jobs/${job}/logs`);
                const buffer = yield* response.arrayBuffer.pipe(
                  Effect.mapError((error) => invalidResponse("read-ci-checks", error.message)),
                );
                const output = failedStepsExcerpt(steps, {
                  format: "job",
                  bytes: new Uint8Array(buffer),
                });
                if (output.length === 0)
                  return yield* invalidResponse(
                    "read-ci-checks",
                    "No failed step logs are available",
                  );
                return output;
              }),
          ),
        );
        yield* Effect.logInfo("Read failed CI step logs", {
          job,
          steps: steps.steps
            .filter(({ conclusion }) => conclusion !== null && FAILED_CONCLUSIONS.has(conclusion))
            .map(({ name }) => name),
        });
        return output;
      });
      const paginate = Effect.fn("GitHubChecks.paginate")(function* <
        P extends { readonly total_count: number },
        A,
      >(
        path: string,
        schema: Schema.Codec<P, unknown, never, unknown>,
        items: (page: P) => ReadonlyArray<A>,
      ) {
        yield* Effect.annotateCurrentSpan({ path });
        const all: Array<A> = [];
        const separator = path.includes("?") ? "&" : "?";
        for (let page = 1; page <= 10; page++) {
          const response = yield* get(`${path}${separator}per_page=100&page=${page}`);
          const body = yield* HttpClientResponse.schemaBodyJson(schema)(response).pipe(
            Effect.mapError((error) => invalidResponse("read-ci-checks", error.message)),
          );
          all.push(...items(body));
          if (page * 100 >= body.total_count) break;
        }
        return all;
      });
      /** Reads the latest check runs on `head`, without those that the App itself posted. */
      const checkRuns = Effect.fn("GitHubChecks.checkRuns")(function* <
        C extends { readonly app?: { readonly slug: string } | null },
      >(
        prefix: string,
        head: CommitSha,
        schema: Schema.Codec<
          { readonly total_count: number; readonly check_runs: ReadonlyArray<C> },
          unknown,
          never,
          unknown
        >,
      ) {
        const { appSlug } = yield* app.installation;
        const all = yield* paginate(
          `${prefix}/commits/${head}/check-runs?filter=latest`,
          schema,
          ({ check_runs }) => check_runs,
        );
        const own = all.filter((run) => run.app?.slug === appSlug);
        if (own.length > 0)
          yield* Effect.logInfo("Left out the check runs that usine posted on the head", {
            head,
            checkRuns: own.length,
          });
        return all.filter((run) => run.app?.slug !== appSlug);
      });
      const runJobs = (prefix: string, run: number) =>
        paginate(
          `${prefix}/actions/runs/${run}/jobs?filter=latest`,
          CompletedJobs,
          ({ jobs }) => jobs,
        );
      const previousSuccessfulJobs = Effect.fn("GitHubChecks.previousSuccessfulJobs")(function* (
        prefix: string,
        run: string,
      ) {
        yield* Effect.annotateCurrentSpan({ prefix, run });
        const metadata = yield* get(`${prefix}/actions/runs/${run}`);
        const workflow = yield* HttpClientResponse.schemaBodyJson(WorkflowRun)(metadata).pipe(
          Effect.mapError((error) => invalidResponse("read-ci-checks", error.message)),
        );
        const response = yield* get(
          `${prefix}/actions/workflows/${workflow.workflow_id}/runs?status=success&event=${encodeURIComponent(workflow.event)}&per_page=1`,
        );
        const previous = yield* HttpClientResponse.schemaBodyJson(WorkflowRuns)(response).pipe(
          Effect.mapError((error) => invalidResponse("read-ci-checks", error.message)),
        );
        const previousRun = previous.workflow_runs[0];
        return previousRun === undefined ? [] : yield* runJobs(prefix, previousRun.id);
      });
      const commitStatuses = Effect.fn("GitHubChecks.commitStatuses")(function* (
        prefix: string,
        head: CommitSha,
      ) {
        const response = yield* get(`${prefix}/commits/${head}/status?per_page=100`);
        const { statuses } = yield* HttpClientResponse.schemaBodyJson(Statuses)(response).pipe(
          Effect.mapError((error) => invalidResponse("read-ci-checks", error.message)),
        );
        return statuses;
      });
      const failedStatuses = (prefix: string, head: CommitSha) =>
        commitStatuses(prefix, head).pipe(
          Effect.map((statuses) => {
            const failures = statuses.filter(
              ({ state }) => state === "failure" || state === "error",
            );
            return CheckFailureEvidence.make({
              checks: failures.map(({ context }) => FailedCheck.make({ name: context })),
              excerpt: failures
                .slice(0, 4)
                .map(({ context, description }) => `${context}\n${description ?? ""}`.slice(-2900))
                .join("\n\n")
                .slice(-12000),
            });
          }),
        );
      /**
       * Returns the contexts of the rollup of `head` that follow the first page, `contexts`.
       * Returns `None` when GitHub no longer reports the rollup of `head`.
       */
      const remainingContexts = Effect.fn("GitHubChecks.remainingContexts")(function* (
        token: InstallationToken,
        repository: { readonly owner: string; readonly name: string },
        head: CommitSha,
        contexts: RollupContexts,
      ) {
        const nodes: Array<RollupContext | null> = [];
        let page = contexts.pageInfo;
        while (page.hasNextPage && page.endCursor !== null) {
          const result = yield* queryGraphql(
            http,
            token,
            "read-ci-checks",
            ROLLUP_CONTEXTS_QUERY,
            { ...repository, head, after: page.endCursor },
            CommitRollupContexts,
          );
          const next = result.repository?.object?.statusCheckRollup?.contexts;
          if (next === undefined) return Option.none<ReadonlyArray<RollupContext | null>>();
          nodes.push(...next.nodes);
          page = next.pageInfo;
        }
        return Option.some<ReadonlyArray<RollupContext | null>>(nodes);
      });
      /**
       * Returns the rollup state of the checks of `head` without the check runs that the App
       * posted, so that a check run of usine's own never holds or fails a CI wait. Reads every
       * page of a rollup that hasn't succeeded.
       */
      const ciRollupState = Effect.fn("GitHubChecks.ciRollupState")(function* (
        token: InstallationToken,
        repository: { readonly owner: string; readonly name: string },
        head: CommitSha,
        rollup: typeof StatusCheckRollup.Type | null,
      ) {
        if (rollup === null) return undefined;
        const { appSlug } = yield* app.installation;
        const contexts = rollup.contexts;
        if (contexts === undefined || rollup.state === "SUCCESS") return rollup.state;
        const remaining = yield* remainingContexts(token, repository, head, contexts);
        if (Option.isNone(remaining)) {
          yield* Effect.logWarning(
            "Read only the first page of the head's checks; its CI state includes usine's check runs",
            { head, read: contexts.nodes.length },
          );
          return rollup.state;
        }
        const nodes = [...contexts.nodes, ...remaining.value];
        if (!nodes.some(postedBy(appSlug))) return rollup.state;
        const others = nodes.filter(
          (node): node is RollupContext => node !== null && !postedBy(appSlug)(node),
        );
        const state = rollupState(others);
        yield* Effect.logInfo("Left out the check runs that usine posted from the CI state", {
          head,
          rollup: rollup.state,
          state: state ?? "none",
          contexts: nodes.length,
        });
        return state;
      });
      const unfinishedCheckRuns = (prefix: string, head: CommitSha) =>
        checkRuns(prefix, head, PendingCheckRuns).pipe(
          Effect.map((runs) => runs.filter(({ status }) => status !== "completed")),
        );
      const pendingStatuses = (prefix: string, head: CommitSha) =>
        commitStatuses(prefix, head).pipe(
          Effect.map((statuses) =>
            statuses
              .filter(({ state }) => state === "pending")
              .map(({ context }): PendingCheckRun => ({
                name: context,
                status: "pending",
                started_at: null,
                details_url: null,
              })),
          ),
        );
      return {
        workflowRuns: Effect.fn("GitHubChecks.workflowRuns")(function* (
          repository: RepositoryName,
          head: CommitSha,
        ) {
          yield* Effect.annotateCurrentSpan({ repository, head });
          const { owner, name } = splitRepositoryName(repository);
          const prefix = `repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
          const latest = new Map<string, HeadWorkflowRun>();
          for (const run of yield* paginate(
            `${prefix}/actions/runs?head_sha=${head}`,
            HeadWorkflowRuns,
            ({ workflow_runs }) => workflow_runs,
          )) {
            const key = `${run.workflow_id}:${run.event}`;
            const previous = latest.get(key);
            if (previous === undefined || previous.run_number < run.run_number)
              latest.set(key, run);
          }
          const workflow = (run: HeadWorkflowRun) =>
            run.name === null || run.name === "" ? `workflow ${run.workflow_id}` : run.name;
          const failed: Array<FailedWorkflowRun> = [];
          const running: Array<RunningWorkflowRun> = [];
          for (const run of latest.values()) {
            if (run.status !== "completed") {
              const jobs = yield* runJobs(prefix, run.id);
              running.push(
                RunningWorkflowRun.make({
                  id: run.id,
                  workflow: workflow(run),
                  status: run.status === null || run.status === "" ? "unknown" : run.status,
                  url: run.html_url,
                  jobs: jobs.map(workflowJob),
                }),
              );
              continue;
            }
            if (run.conclusion !== "failure" && run.conclusion !== "cancelled") continue;
            const jobs = yield* runJobs(prefix, run.id);
            failed.push(
              FailedWorkflowRun.make({
                id: run.id,
                workflow: workflow(run),
                conclusion: run.conclusion,
                url: run.html_url,
                jobs: jobs.map(workflowJob),
              }),
            );
          }
          yield* Effect.logInfo("Read workflow runs on the head", {
            repository,
            head,
            workflows: latest.size,
            failed: failed.map(({ id }) => id),
            running: running.map(({ id }) => id),
          });
          return HeadWorkflowRunState.make({ failed, running });
        }),
        unfinishedChecks: Effect.fn("GitHubChecks.unfinishedChecks")(function* (
          repository: RepositoryName,
          head: CommitSha,
        ) {
          yield* Effect.annotateCurrentSpan({ repository, head });
          const { owner, name } = splitRepositoryName(repository);
          const prefix = `repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
          const runs = yield* unfinishedCheckRuns(prefix, head);
          const statuses = yield* pendingStatuses(prefix, head).pipe(
            Effect.catchIf(isRefusal, (error) =>
              Effect.logWarning(
                "Commit statuses on the head are unreadable; the unfinished checks are the check runs alone",
                { repository, head, errorTag: error._tag, message: error.message },
              ).pipe(Effect.as<ReadonlyArray<PendingCheckRun>>([])),
            ),
          );
          yield* Effect.logInfo("Read unfinished CI checks", {
            repository,
            head,
            checkRuns: runs.length,
            statuses: statuses.length,
          });
          return [...runs, ...statuses].map(({ name, details_url }) =>
            UnfinishedCheck.make({ name, actionsJob: actionsJobRef(details_url) }),
          );
        }),
        pendingDetails: Effect.fn("GitHubChecks.pendingDetails")(function* (
          repository: RepositoryName,
          head: CommitSha,
          historyDeadline: DateTime.Utc,
        ) {
          yield* Effect.annotateCurrentSpan({ repository, head });
          const { owner, name } = splitRepositoryName(repository);
          const prefix = `repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
          const runs = yield* unfinishedCheckRuns(prefix, head);
          const pending: ReadonlyArray<PendingCheckRun> =
            runs.length > 0 ? runs : yield* pendingStatuses(prefix, head);
          const shown = [
            ...pending.filter(({ status }) => status === "in_progress"),
            ...pending.filter(({ status }) => status !== "in_progress"),
          ].slice(0, PENDING_CHECK_LIMIT);
          const jobRun = (check: PendingCheckRun) =>
            check.status === "in_progress"
              ? Option.map(actionsJobRef(check.details_url), ({ runId }) => String(runId))
              : Option.none();
          const historyRuns = [...new Set(shown.flatMap((check) => Option.toArray(jobRun(check))))];
          const histories = new Map<string, ReadonlyArray<CompletedJob>>();
          const now = yield* Clock.currentTimeMillis;
          // Each history read records its result at once, so the deadline keeps the reads that ended.
          const readHistories = Effect.gen(function* () {
            for (const run of historyRuns) {
              const result = yield* previousSuccessfulJobs(prefix, run).pipe(Effect.result);
              if (Result.isSuccess(result)) {
                histories.set(run, result.success);
                continue;
              }
              const error = result.failure;
              if (error._tag === "GitHubRateLimitError") {
                yield* Effect.logWarning(
                  "GitHub rate limit reached; the remaining CI duration history reads are skipped",
                  { repository, head, run, retryAt: error.retryAt },
                );
                return;
              }
              yield* Effect.logWarning("CI duration history unavailable", {
                repository,
                head,
                run,
                errorTag: error._tag,
                message: error.message,
              });
            }
          });
          if (historyRuns.length > 0) {
            const remaining = DateTime.toEpochMillis(historyDeadline) - now;
            const read =
              remaining > 0
                ? yield* readHistories.pipe(Effect.timeoutOption(Duration.millis(remaining)))
                : Option.none();
            if (Option.isNone(read))
              yield* Effect.logWarning(
                "CI duration history reads reached their deadline; the remaining jobs report no previous duration",
                { repository, head, read: histories.size, runs: historyRuns.length },
              );
          }
          const checks = shown.map((check) =>
            PendingCheck.make({
              name: check.name,
              status: check.status,
              startedAt: Option.fromNullOr(check.started_at),
              elapsedMilliseconds: Option.fromNullOr(check.started_at).pipe(
                Option.map((startedAt) => Math.max(0, now - DateTime.toEpochMillis(startedAt))),
              ),
              previousDurationMilliseconds: jobRun(check).pipe(
                Option.flatMap((run) =>
                  Option.fromNullishOr(
                    histories
                      .get(run)
                      ?.find(
                        ({ name, conclusion }) => name === check.name && conclusion === "success",
                      ),
                  ),
                ),
                Option.flatMap(jobDuration),
              ),
            }),
          );
          yield* Effect.logInfo("Read pending CI checks", {
            repository,
            head,
            source: runs.length > 0 ? "check-runs" : "commit-statuses",
            pending: pending.length,
            histories: histories.size,
          });
          return PendingCheckReport.make({ checks, omitted: pending.length - shown.length });
        }),
        snapshot: Effect.fn("GitHubChecks.snapshot")(function* (
          repository: RepositoryName,
          item: ItemNumber,
        ) {
          yield* Effect.annotateCurrentSpan({ repository, item });
          const { owner, name } = splitRepositoryName(repository);
          const installationToken = yield* app.installationToken;
          const result = yield* queryGraphql(
            http,
            installationToken,
            "read-ci-checks",
            HEAD_QUERY,
            { owner, name, number: item },
            Head,
          );
          const pr = result.repository?.pullRequest;
          if (pr === undefined || pr === null)
            return yield* invalidResponse(
              "read-ci-checks",
              "The pull request awaiting CI is unavailable",
            );
          const state = yield* ciRollupState(
            installationToken,
            { owner, name },
            pr.headRefOid,
            pr.statusCheckRollup,
          );
          const pullRequestState =
            pr.state === "OPEN" ? "open" : pr.state === "MERGED" ? "merged" : "closed";
          // GitHub's schema makes both `headRef` and its `target` nullable.
          const branchHead = pr.headRef?.target?.oid ?? pr.headRefOid;
          if (branchHead !== pr.headRefOid) {
            yield* Effect.logInfo("Pull request head lags its branch; CI remains pending", {
              repository,
              item,
              branchHead,
              pullRequestHead: pr.headRefOid,
            });
            return CheckSnapshot.make({ head: branchHead, pullRequestState, state: "pending" });
          }
          return CheckSnapshot.make({
            head: pr.headRefOid,
            pullRequestState,
            state:
              state === "SUCCESS"
                ? "success"
                : state === "FAILURE" || state === "ERROR"
                  ? "failure"
                  : state === undefined && pr.mergeable === "CONFLICTING"
                    ? "conflict"
                    : "pending",
          });
        }),
        failures: Effect.fn("GitHubChecks.failures")(function* (
          repository: RepositoryName,
          head: CommitSha,
        ) {
          yield* Effect.annotateCurrentSpan({ repository, head });
          const { owner, name } = splitRepositoryName(repository);
          const prefix = `repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
          const failed = (yield* checkRuns(prefix, head, Checks)).filter(
            ({ conclusion }) => conclusion !== null && FAILED_CONCLUSIONS.has(conclusion),
          );
          const excerpts: Array<string> = [];
          const archives = new Map<string, Uint8Array>();
          for (const check of failed.slice(0, 4)) {
            const log = Option.match(actionsJobRef(check.details_url), {
              onNone: (): Effect.Effect<string, GitHubAppError> =>
                Effect.succeed(check.output.text ?? check.output.summary ?? ""),
              onSome: ({ jobId }) => jobFailure(prefix, String(jobId), archives),
            });
            const output = yield* log.pipe(
              Effect.catchIf(
                (error) => error._tag !== "GitHubRateLimitError",
                (error) =>
                  Effect.logWarning("CI job log unavailable; using the check output", {
                    repository,
                    head,
                    job: check.name,
                    errorTag: error._tag,
                  }).pipe(Effect.as(check.output.text ?? check.output.summary ?? error.message)),
              ),
            );
            excerpts.push(`${check.name}\n${output.slice(-2800)}`);
          }
          if (failed.length === 0) return yield* failedStatuses(prefix, head);
          yield* Effect.logInfo("Read failed CI checks", {
            repository,
            head,
            jobs: failed.map(({ name }) => name),
          });
          return CheckFailureEvidence.make({
            checks: failed.map(({ name, details_url }) =>
              FailedCheck.make({ name, actionsJob: actionsJobRef(details_url) }),
            ),
            excerpt: excerpts.join("\n\n").slice(-12000),
          });
        }),
        failedStatuses: Effect.fn("GitHubChecks.failedStatuses")(function* (
          repository: RepositoryName,
          head: CommitSha,
        ) {
          yield* Effect.annotateCurrentSpan({ repository, head });
          const { owner, name } = splitRepositoryName(repository);
          return yield* failedStatuses(
            `repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`,
            head,
          );
        }),
      };
    }),
  );
}
