import type { WorkflowRunId } from "@usine/core/ci";
import type {
  FailedCheck,
  FailedWorkflowRun,
  HeadWorkflowRunState,
  PendingCheck,
  PendingCheckReport,
  RunningWorkflowRun,
  WorkflowJob,
} from "@usine/github/checks";
import { Option } from "effect";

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

/** The only failed job of a workflow run and the jobs it needs that didn't finish or were canceled. */
interface LoneJobFailure {
  readonly job: WorkflowJob;
  readonly unfinished: ReadonlyArray<WorkflowJob>;
}

/**
 * A workflow run on the head that didn't run or finish in full. `state` is the conclusion of a
 * run that concluded, or the status of a run still going.
 */
export interface UnfinishedRun {
  readonly id: WorkflowRunId;
  readonly workflow: string;
  readonly url: string;
  readonly state: string;
  readonly jobs: ReadonlyArray<WorkflowJob>;
  readonly loneFailure: Option.Option<LoneJobFailure>;
}

/**
 * Returns the jobs that `job` needs that GitHub canceled or that didn't complete. A skipped job that
 * it needs stands for the jobs that the skipped job needs.
 */
const unfinishedNeeds = (job: WorkflowJob, jobs: ReadonlyArray<WorkflowJob>) => {
  const byId = new Map(jobs.map((other) => [other.id, other]));
  const needed = new Set(job.needs);
  // The iteration also visits the IDs that it adds, and visits each ID once.
  for (const id of needed) {
    const other = byId.get(id);
    if (other !== undefined && Option.contains(other.conclusion, "skipped"))
      other.needs.forEach((need) => needed.add(need));
  }
  return jobs.filter(
    ({ id, status, canceled }) => needed.has(id) && (canceled || status !== "completed"),
  );
};

/**
 * Returns the only failed job of a run if it's a gate job, which needs jobs that didn't finish or
 * were canceled. Returns `None` if no job or several jobs failed, or if all jobs that the failed job
 * needs finished.
 */
const loneJobFailure = (jobs: ReadonlyArray<WorkflowJob>): Option.Option<LoneJobFailure> => {
  const [job, ...others] = jobs.filter(({ failed }) => failed);
  if (job === undefined || others.length > 0) return Option.none();
  const unfinished = unfinishedNeeds(job, jobs);
  return unfinished.length === 0 ? Option.none() : Option.some({ job, unfinished });
};

/**
 * Returns whether a run, concluded or still going, failed through a job that a fix can address: more
 * than one failed job, or one failed job that isn't a gate job. A canceled job isn't a failed one.
 */
const failedInFull = ({ jobs }: FailedWorkflowRun | RunningWorkflowRun) =>
  jobs.some(({ failed }) => failed) && Option.isNone(loneJobFailure(jobs));

/**
 * Returns the workflow runs on the head that concluded without running in full and the runs still
 * going.
 */
export const unfinishedRuns = ({ failed, running }: HeadWorkflowRunState) => ({
  incomplete: failed
    .filter((run) => !failedInFull(run))
    .map(({ id, workflow, url, conclusion, jobs }): UnfinishedRun => ({
      id,
      workflow,
      url,
      state: conclusion,
      jobs,
      loneFailure: loneJobFailure(jobs),
    })),
  running: running.map(({ id, workflow, url, status, jobs }): UnfinishedRun => ({
    id,
    workflow,
    url,
    state: status,
    jobs,
    loneFailure: loneJobFailure(jobs),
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

/** Names each workflow run that failed in full, with its failed jobs. */
export const failedRunDetails = (runs: ReadonlyArray<FailedWorkflowRun | RunningWorkflowRun>) =>
  runs
    .map(
      ({ id, workflow, url, jobs }) =>
        `${workflow} (run ${id}; ${jobNames(jobs.filter(({ failed }) => failed))} failed): ${url}`,
    )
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
export const wasCanceled = ({ state, jobs }: UnfinishedRun) =>
  state === "cancelled" || jobs.some(({ canceled }) => canceled);

/**
 * Returns how workflow runs that didn't run or finish in full end a CI wait without another failed
 * job. Before the deadline, a run still going keeps the wait pending (`Running`), and so do canceled
 * runs that a rerun can still finish (`Canceled`). Otherwise, a run that concluded without running in
 * full ends the wait (`Incomplete`). At the deadline, `Incomplete` names every run that didn't run or
 * finish in full, and `Stalled` names the runs still going when no job on the head failed or was
 * canceled and no run ran only in part. `failed` lists the runs that failed in full, which need a rerun
 * or a fix as well; a run still going that already failed in full is in both `running` and `failed`.
 */
export const unfinishedCi = (state: HeadWorkflowRunState, timedOut: boolean) => {
  const { incomplete, running } = unfinishedRuns(state);
  if (!timedOut && running.length > 0) return { _tag: "Running", runs: running } as const;
  if (!timedOut && incomplete.length > 0 && incomplete.every(wasCanceled))
    return { _tag: "Canceled", runs: incomplete } as const;
  const failed = [...state.failed, ...state.running].filter(failedInFull);
  if (
    incomplete.length > 0 ||
    (running.length > 0 &&
      (failed.length > 0 ||
        running.some((run) => wasCanceled(run) || Option.isSome(run.loneFailure))))
  )
    return { _tag: "Incomplete", incomplete, running, failed } as const;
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
