import type {
  FailedCheck,
  HeadWorkflowRunState,
  PendingCheck,
  PendingCheckReport,
  WorkflowJob,
} from "@usine/github/checks";
import { DateTime, Option } from "effect";

const durationMinutes = (milliseconds: number) => `${Math.ceil(milliseconds / 60000)} min`;

const pendingCheckDetail = (check: PendingCheck) => {
  if (check.status !== "in_progress")
    return `${check.name} is ${check.status.replaceAll("_", " ")}.`;
  const running = Option.match(check.elapsedMilliseconds, {
    onNone: () => `${check.name} is running with no recorded start time`,
    onSome: (milliseconds) => `${check.name} has been running for ${durationMinutes(milliseconds)}`,
  });
  const previous = Option.match(check.previousDurationMilliseconds, {
    onNone: () => "no previous successful duration is available",
    onSome: (milliseconds) => `its last successful run took ${durationMinutes(milliseconds)}`,
  });
  return `${running}; ${previous}.`;
};

export const pendingCheckDetails = ({ checks, omitted }: PendingCheckReport) =>
  checks.length === 0
    ? "No pending check runs or commit statuses were reported for this head."
    : [
        ...checks.map(pendingCheckDetail),
        ...(omitted === 0
          ? []
          : [`${omitted} more pending ${omitted === 1 ? "check is" : "checks are"} not listed.`]),
      ].join(" ");

/** The only failed job of a workflow run and the jobs of that run that didn't finish or were canceled. */
interface LoneJobFailure {
  readonly job: WorkflowJob;
  readonly unfinished: ReadonlyArray<WorkflowJob>;
}

/**
 * A workflow run on the head that didn't run or finish in full. `state` is the conclusion of a
 * run that concluded, or the status of a run still going.
 */
export interface UnfinishedRun {
  readonly id: number;
  readonly workflow: string;
  readonly url: string;
  readonly state: string;
  readonly jobs: ReadonlyArray<WorkflowJob>;
  readonly loneFailure: Option.Option<LoneJobFailure>;
}

/**
 * Returns whether `job` was created once `canceled` had ended, as GitHub creates a gate job when the
 * jobs it needs end. A job whose own failure canceled its matrix siblings was created before that.
 */
const createdAfterCancel = (job: WorkflowJob, canceled: WorkflowJob) =>
  canceled.canceled &&
  Option.exists(job.createdAt, (createdAt) =>
    Option.exists(canceled.completedAt, (endedAt) =>
      DateTime.isGreaterThanOrEqualTo(createdAt, endedAt),
    ),
  );

/**
 * Returns the only failed job of a run with the jobs that didn't finish, or `None` if no job
 * failed, several failed, or every other job finished. In a run still going, a job in progress may
 * still finish, so only queued or waiting jobs count. Canceled jobs count when the failed job was
 * created after one of them was canceled.
 */
const loneJobFailure = (
  jobs: ReadonlyArray<WorkflowJob>,
  concluded: boolean,
): Option.Option<LoneJobFailure> => {
  const failed = jobs.filter(({ failed }) => failed);
  const [job] = failed;
  if (failed.length !== 1 || job === undefined) return Option.none();
  const afterCancel = jobs.some((other) => createdAfterCancel(job, other));
  const unfinished = jobs.filter(({ status, canceled }) =>
    status === "completed" ? afterCancel && canceled : concluded || status !== "in_progress",
  );
  return unfinished.length === 0 ? Option.none() : Option.some({ job, unfinished });
};

/**
 * Sorts the workflow runs on the head into runs that concluded without running in full and runs
 * still going. A run concluded in full when it failed through a job that a fix can address: more
 * than one failed job, or one failed job that no unfinished or canceled job explains. A canceled job
 * isn't a failed one.
 */
export const unfinishedRuns = ({ failed, running }: HeadWorkflowRunState) => ({
  incomplete: failed.flatMap(({ id, workflow, url, conclusion, jobs }): Array<UnfinishedRun> => {
    const lone = loneJobFailure(jobs, true);
    return Option.isNone(lone) && jobs.some(({ failed }) => failed)
      ? []
      : [{ id, workflow, url, state: conclusion, jobs, loneFailure: lone }];
  }),
  running: running.map(({ id, workflow, url, status, jobs }): UnfinishedRun => ({
    id,
    workflow,
    url,
    state: status,
    jobs,
    loneFailure: loneJobFailure(jobs, false),
  })),
});

const jobNames = (jobs: ReadonlyArray<WorkflowJob>) => jobs.map(({ name }) => name).join(", ");

export const workflowRunDetails = (runs: ReadonlyArray<UnfinishedRun>) =>
  runs
    .map((run) => {
      const lone = Option.match(run.loneFailure, {
        onNone: () => {
          const canceled = run.jobs.filter(({ canceled }) => canceled);
          return canceled.length === 0 ? "" : `; ${jobNames(canceled)} didn't finish`;
        },
        onSome: ({ job, unfinished }) =>
          `; job ${job.name} failed while ${jobNames(unfinished)} didn't finish`,
      });
      return `${run.workflow} (run ${run.id}, ${run.state}${lone}): ${run.url}`;
    })
    .join("; ");

/**
 * Returns whether a failed check only reflects a workflow run on the head that didn't run or
 * finish in full: it is the run's lone failed job, a canceled job, or a job of an earlier attempt of
 * a run that GitHub Actions reran. Checks without an Actions job never match.
 */
export const unfinishedRunFailure = ({
  incomplete,
  running,
}: ReturnType<typeof unfinishedRuns>) => {
  const runs = new Map([...incomplete, ...running].map((run) => [run.id, run]));
  return ({ actionsJob }: FailedCheck) =>
    Option.exists(actionsJob, ({ runId, jobId }) => {
      const run = runs.get(runId);
      if (run === undefined) return false;
      const job = run.jobs.find(({ id }) => id === jobId);
      return (
        job === undefined ||
        job.canceled ||
        Option.exists(run.loneFailure, ({ job }) => job.id === jobId)
      );
    });
};

/** Returns whether GitHub canceled `run` or one of its jobs, so a rerun can still finish it. */
const wasCanceled = ({ state, jobs }: UnfinishedRun) =>
  state === "cancelled" || jobs.some(({ canceled }) => canceled);

/**
 * Returns how workflow runs that didn't run or finish in full end a CI wait without another failed
 * job. Before the deadline, a run still going keeps the wait pending (`Running`), and so do canceled
 * runs that a rerun can still finish (`Canceled`). Otherwise, a run that concluded without running in
 * full ends the wait (`Incomplete`). At the deadline, `Incomplete` names every run that didn't run or
 * finish in full, including a lone failed job whose sibling jobs are still queued, and `Stalled`
 * names the runs still going when no run ran only in part.
 */
export const unfinishedCi = (state: HeadWorkflowRunState, timedOut: boolean) => {
  const { incomplete, running } = unfinishedRuns(state);
  if (!timedOut && running.length > 0) return { _tag: "Running", runs: running } as const;
  if (!timedOut && incomplete.length > 0 && incomplete.every(wasCanceled))
    return { _tag: "Canceled", runs: incomplete } as const;
  if (
    incomplete.length > 0 ||
    (timedOut && running.some(({ loneFailure }) => Option.isSome(loneFailure)))
  )
    return { _tag: "Incomplete", incomplete, running } as const;
  if (running.length === 0) return { _tag: "Concluded" } as const;
  return { _tag: "Stalled", runs: running } as const;
};

/**
 * Returns the failed checks whose job the workflow-run read listed as not completed. Such a job
 * failed after that read, so the read can't judge whether the failure is a fix to make.
 */
export const failuresAfterRunRead = (
  { failed, running }: HeadWorkflowRunState,
  checks: ReadonlyArray<FailedCheck>,
) => {
  const jobs = new Map([...failed, ...running].map(({ id, jobs }) => [id, jobs]));
  return checks.filter(({ actionsJob }) =>
    Option.exists(actionsJob, ({ runId, jobId }) =>
      (jobs.get(runId) ?? []).some(({ id, status }) => id === jobId && status !== "completed"),
    ),
  );
};
