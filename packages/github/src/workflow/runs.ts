import { WorkflowRunId } from "@usine/core/ci";
import { type Brand, Effect, Option, Schema } from "effect";
import { FAILED_CONCLUSIONS } from "../actions-log.ts";

/** GitHub's ID of a job in one attempt of a workflow run. */
export const WorkflowJobId = Schema.Int.check(Schema.isGreaterThan(0)).pipe(
  Schema.brand("WorkflowJobId"),
);
export type WorkflowJobId = typeof WorkflowJobId.Type;

/** A job in the latest attempt of a workflow run. */
export class WorkflowJob extends Schema.Class<
  WorkflowJob,
  Brand.Brand<"@usine/github/checks/WorkflowJob">
>("WorkflowJob")({
  id: WorkflowJobId,
  name: Schema.NonEmptyString,
  /** The job's status, such as `queued`, `waiting`, `in_progress`, or `completed`. */
  status: Schema.NonEmptyString,
  /** The job's conclusion, or `None` until it completes. */
  conclusion: Schema.Option(Schema.NonEmptyString).pipe(
    Schema.withConstructorDefault(Effect.succeedNone),
  ),
  /**
   * The IDs of the run's jobs that the workflow file at the head lists in this job's `needs`. Read
   * only for a run with a failed job beside a canceled or unfinished one; otherwise empty, as it is
   * when the file can't be read.
   */
  needs: Schema.Array(WorkflowJobId).pipe(
    Schema.withConstructorDefault(Effect.succeed<ReadonlyArray<WorkflowJobId>>([])),
  ),
  /**
   * Whether the job failed only in steps that check the results of the jobs in its `needs`, as a
   * gate job does. Read from the workflow file with `needs`; `false` when that isn't known.
   */
  failedOnNeeds: Schema.Boolean.pipe(Schema.withConstructorDefault(Effect.succeed(false))),
}) {
  /** Whether the job itself failed, such as `failure` or `timed_out`, and wasn't canceled. */
  get failed(): boolean {
    return (
      !this.canceled &&
      Option.exists(this.conclusion, (conclusion) => FAILED_CONCLUSIONS.has(conclusion))
    );
  }

  /**
   * Whether GitHub canceled the job, for example because a person or a workflow canceled its run,
   * it reached its time limit, or a newer run in its concurrency group replaced its run.
   */
  get canceled(): boolean {
    return Option.contains(this.conclusion, "cancelled");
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
  id: WorkflowRunId,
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
  id: WorkflowRunId,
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
