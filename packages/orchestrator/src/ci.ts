import { ConfigParser } from "@usine/config/parser";
import type { ManagedRepo } from "@usine/config/factory";
import type { LoadedInstance } from "@usine/config/instance";
import type { LoopFile } from "@usine/config/loop";
import { matchesLoop } from "@usine/config/project";
import { repositoryContext } from "@usine/config/payload-slices";
import { AttemptTask } from "@usine/core/attempt";
import {
  CiFailed,
  type CiHandoff,
  CiHandedOff,
  CiIncomplete,
  type CiLabelMutation,
  CiPassed,
  CiPassedWithoutLabels,
  CiPullRequestClosed,
  CiSuperseded,
  CiTimedOut,
  missingLoopLabels,
} from "@usine/core/ci";
import type { AttemptId } from "@usine/core/attempt";
import type { OperatorActor } from "@usine/core/operator";
import type { CycleGeneration } from "@usine/core/cycle-budget";
import { GitHubItemKey, ItemNumber } from "@usine/core/item";
import { RunId } from "@usine/core/run";
import {
  canonicalRepositoryName,
  CommitSha,
  type RepositoryName,
  RepositoryRevision,
} from "@usine/core/repository";
import { CycleBudgets } from "@usine/engine/cycle-budget";
import {
  ciFixDedupKey,
  type EnginePersistenceError,
  RunEngine,
  RunOperationRejectedError,
  type RunEngineError,
  Submission,
} from "@usine/engine/engine";
import { LoopControl } from "@usine/engine/loop-control";
import { type AdmissionSettings, TriggerRecheck } from "@usine/engine/trigger-condition";
import { RepositoryLabelProjectionReader } from "@usine/engine/repository-label-projection";
import { RunReader, type RunSnapshot } from "@usine/engine/run-reader";
import { ExpressionEngine } from "@usine/expression/expression-engine";
import {
  type CheckFailureEvidence,
  type FailedCheck,
  GitHubChecks,
  HeadWorkflowRunState,
  type PendingCheck,
  type PendingCheckReport,
  type UnfinishedCheck,
  type WorkflowJob,
} from "@usine/github/checks";
import { GitHubItemWriter, ItemLabelMutation } from "@usine/github/item-writer";
import {
  ItemContentHash,
  ItemProjection,
  ItemProjectionWriter,
} from "@usine/engine/item-projection";
import {
  type ChangedItem,
  ChangedPullRequest,
  GitHubPolling,
  type PayloadSnapshot,
  PullRequestSnapshot,
} from "@usine/github/polling";
import { type GitHubError, GitHubIdentity, isRefusal } from "@usine/github/identity";
import {
  type Brand,
  Context,
  DateTime,
  Effect,
  Layer,
  Match,
  Option,
  Result,
  Schema,
} from "effect";
import {
  boardRepository,
  loopSettings,
  readBoardLanes,
  recordedPrompt,
  resolveTriggerLoop,
  resolveTriggerLoops,
  triggerSubmission,
  withGeneratedInstructions,
} from "./trigger-submission.ts";
import { needsCiFix } from "./plugins/bundled/github/polling/ci-fix-state.ts";
import {
  type RepositoryPollError,
  latestPollAt,
  repositoryFailureLogFields,
} from "./plugins/bundled/github/polling/cycle.ts";
import { RepositoryPollFailure } from "@usine/api/needs";
import { failureStatus } from "./github-access/github-access.ts";
import type { RepositoryOutcome } from "./plugins/bundled/github/polling/failure-streaks.ts";
import { gitHubItemKey } from "./plugins/bundled/github/polling/repository-sync.ts";
import { issueSource, pullRequestSource } from "./plugins/bundled/github/streams.ts";
import { bundledApprovalNotes } from "./plugins/bundled/bundled.ts";
import { payloadLabels } from "./item-labels.ts";
import { StreamCatalog } from "@usine/config/stream";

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

const pendingCheckDetails = ({ checks, omitted }: PendingCheckReport) =>
  checks.length === 0
    ? "No pending check runs or commit statuses were reported for this head."
    : [
        ...checks.map(pendingCheckDetail),
        ...(omitted === 0
          ? []
          : [`${omitted} more pending ${omitted === 1 ? "check is" : "checks are"} not listed.`]),
      ].join(" ");

/** The only failed job of a workflow run and the jobs of that run that didn't finish. */
interface LoneJobFailure {
  readonly job: WorkflowJob;
  readonly unfinished: ReadonlyArray<WorkflowJob>;
}

/**
 * A workflow run on the head that didn't run or finish in full. `state` is the conclusion of a
 * run that concluded, or the status of a run still going.
 */
interface UnfinishedRun {
  readonly id: number;
  readonly workflow: string;
  readonly url: string;
  readonly state: string;
  readonly jobs: ReadonlyArray<WorkflowJob>;
  readonly loneFailure: Option.Option<LoneJobFailure>;
}

/**
 * Returns the only failed job of a run with the jobs that didn't finish, or `None` if no job
 * failed, several failed, or every other job finished. In a run still going, a job in progress may
 * still finish, so only queued or waiting jobs count.
 */
const loneJobFailure = (
  jobs: ReadonlyArray<WorkflowJob>,
  concluded: boolean,
): Option.Option<LoneJobFailure> => {
  const failed = jobs.filter(({ failed }) => failed);
  const [job] = failed;
  if (failed.length !== 1 || job === undefined) return Option.none();
  const unfinished = jobs.filter(({ status }) =>
    concluded ? status !== "completed" : status !== "completed" && status !== "in_progress",
  );
  return unfinished.length === 0 ? Option.none() : Option.some({ job, unfinished });
};

/**
 * Sorts the workflow runs on the head into runs that concluded without running in full and runs
 * still going. A run concluded in full when it failed through a job that a fix can address: more
 * than one failed job, or one failed job with every other job finished.
 */
const unfinishedRuns = ({ failed, running }: HeadWorkflowRunState) => ({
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

const workflowRunDetails = (runs: ReadonlyArray<UnfinishedRun>) =>
  runs
    .map((run) => {
      const lone = Option.match(run.loneFailure, {
        onNone: () => "",
        onSome: ({ job, unfinished }) =>
          `; job ${job.name} failed while ${unfinished.map(({ name }) => name).join(", ")} didn't finish`,
      });
      return `${run.workflow} (run ${run.id}, ${run.state}${lone}): ${run.url}`;
    })
    .join("; ");

/**
 * Returns whether a failed check only reflects a workflow run on the head that didn't run or
 * finish in full: it is the run's lone failed job, or a job of an earlier attempt of a run that
 * GitHub Actions reran. Checks without an Actions job never match.
 */
const unfinishedRunFailure = ({ incomplete, running }: ReturnType<typeof unfinishedRuns>) => {
  const runs = new Map([...incomplete, ...running].map((run) => [run.id, run]));
  return ({ actionsJob }: FailedCheck) =>
    Option.exists(actionsJob, ({ runId, jobId }) => {
      const run = runs.get(runId);
      return (
        run !== undefined &&
        (!run.jobs.some(({ id }) => id === jobId) ||
          Option.exists(run.loneFailure, ({ job }) => job.id === jobId))
      );
    });
};

/**
 * Returns how workflow runs that didn't run or finish in full end a CI wait without another failed
 * job. Before the deadline, a run still going keeps the wait pending (`Running`), and otherwise a
 * run that concluded without running in full ends it (`Incomplete`). At the deadline, `Incomplete`
 * names every run that didn't run or finish in full, including a lone failed job whose sibling
 * jobs are still queued, and `Stalled` names the runs still going when no run ran only in part.
 */
const unfinishedCi = (state: HeadWorkflowRunState, timedOut: boolean) => {
  const { incomplete, running } = unfinishedRuns(state);
  if (!timedOut && running.length > 0) return { _tag: "Running", runs: running } as const;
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
const failuresAfterRunRead = (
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

const pullRequestUrl = (repository: RepositoryName, pullRequest: number) =>
  `https://github.com/${repository}/pull/${pullRequest}`;

const checksUrl = (repository: RepositoryName, pullRequest: number) =>
  `${pullRequestUrl(repository, pullRequest)}/checks`;

/**
 * Returns the operator-facing explanation of why the label changes of the CI wait `handoff` lack
 * those of a Loop, or `None` when they include them.
 */
const missingLabelsMessage = (wait: RunSnapshot, handoff: CiHandoff): Option.Option<string> => {
  const { head, pullRequest } = handoff;
  return Option.map(missingLoopLabels(handoff, wait.run.loop), ({ loop, reason }) => {
    const chain = loop === wait.run.loop ? "" : `, whose run this run's CI fix continues,`;
    const why = Match.value(reason).pipe(
      Match.when(
        "unconfigured",
        () =>
          `loop ${loop}${chain} wasn't configured when its attempt ended, so the wait has none of its labels.on_green changes`,
      ),
      Match.when(
        "unrecorded",
        () =>
          `an earlier version of usine recorded the CI wait of loop ${loop}${chain} and read its ci.on_green only when CI passed, and ci.on_green was removed`,
      ),
      Match.exhaustive,
    );
    return `CI passed on head ${head}, and usine applied the ${handoff.onGreen.length} label changes that the CI wait recorded, but ${why}. Apply loop ${loop}'s labels to pull request #${pullRequest} or its issue by hand, then mark the failure resolved. Pull request: ${pullRequestUrl(wait.repository, pullRequest)}`;
  });
};

const afterGreen = (head: CommitSha) =>
  `After CI on head ${head} passes, apply the completion labels from Needs attention.`;

/**
 * CI on the recorded head of a failed CI wait hasn't passed, or its pull request closed without a
 * merge, so its completion labels stay unapplied.
 */
export class CiNotPassedError extends Schema.TaggedError<
  CiNotPassedError,
  Brand.Brand<"@usine/orchestrator/ci/CiNotPassedError">
>("@usine/orchestrator/CiNotPassedError")("CiNotPassedError", {
  runId: RunId,
  head: CommitSha,
  /** An operator-facing explanation of what CI on the head still lacks. */
  message: Schema.NonEmptyString,
}) {}

const PENDING_DIAGNOSTICS_LIMIT = "10 seconds";
const PENDING_HISTORY_LIMIT = { seconds: 7 };

const noWorkflowRuns = HeadWorkflowRunState.make({ failed: [], running: [] });

const decodeGitHubItemKey = Schema.decodeUnknownOption(GitHubItemKey);

/** A fetched pull request snapshot, its projection, and the cycle generation read before it. */
interface ObservedItem {
  readonly projection: ItemProjection;
  readonly cycleGeneration: CycleGeneration;
}

/**
 * Fetches the pull request of a CI wait and updates its Board projection, so that the CI fix and
 * the Board read the same snapshot. Reads the Item's cycle generation before the fetch.
 */
const observeItem = Effect.fn("CiMonitor.observeItem")(function* (
  repository: RepositoryName,
  changed: ChangedItem,
) {
  yield* Effect.annotateCurrentSpan({ repository, item: changed.number });
  const github = yield* GitHubPolling;
  const items = yield* ItemProjectionWriter;
  const budgets = yield* CycleBudgets;
  const itemKey = gitHubItemKey(repository, changed.number);
  const cycleGeneration = yield* budgets.generation(itemKey);
  const snapshot = yield* github.snapshot(repository, changed);
  const projection = ItemProjection.make({
    itemKey,
    repository,
    source: changed._tag === "ChangedIssue" ? issueSource : pullRequestSource,
    number: ItemNumber.make(changed.number),
    contentHash: ItemContentHash.make(snapshot.contentHash),
    payload: snapshot.payload,
  });
  yield* items.upsert(projection);
  yield* Effect.logDebug("Fetched changed-item snapshot", {
    repository,
    item: projection.number,
    stream: projection.source,
    contentHash: projection.contentHash,
  });
  return { snapshot, projection, cycleGeneration } satisfies ObservedItem & {
    readonly snapshot: PayloadSnapshot;
  };
});

/** Settles persisted CI waits during polling and webhook hints, without worker reservations. */
export class CiMonitor extends Context.Service<
  CiMonitor,
  {
    readonly reconcile: (
      instance: LoadedInstance,
      repository: Option.Option<RepositoryName>,
    ) => Effect.Effect<
      {
        /** Settled observations and paused repositories with persisted CI waits. */
        readonly outcomes: ReadonlyArray<RepositoryOutcome>;
        readonly failures: ReadonlyArray<RepositoryPollFailure>;
        readonly nextPollAt: Option.Option<DateTime.Utc>;
      },
      EnginePersistenceError
    >;
    /**
     * Applies the label changes that a Run recorded when its CI wait started, after the wait ended
     * because CI on its head didn't finish, then resolves the failure of `attemptId`. CI on the
     * recorded head must read green with every workflow run on it concluded in full, and the pull
     * request must not be closed without a merge. If GitHub refuses the workflow-run read, the
     * check rollup decides alone. Fails with `CiNotPassedError` otherwise, or with
     * `RunOperationRejectedError` if the Run kept no CI wait or `attemptId` isn't its unresolved
     * latest failure.
     */
    readonly applyLabelsAfterGreen: (
      runId: RunId,
      attemptId: AttemptId,
      operator: Option.Option<OperatorActor>,
    ) => Effect.Effect<void, CiNotPassedError | RunEngineError | GitHubError>;
  }
>()("@usine/orchestrator/ci/CiMonitor") {
  static readonly layer = Layer.effect(
    CiMonitor,
    Effect.gen(function* () {
      const engine = yield* RunEngine;
      const streams = yield* StreamCatalog;
      const budgets = yield* CycleBudgets;
      const reader = yield* RunReader;
      const checks = yield* GitHubChecks;
      const writer = yield* GitHubItemWriter;
      const parser = yield* ConfigParser;
      const expressions = yield* ExpressionEngine;
      const identity = yield* GitHubIdentity;
      const control = yield* LoopControl;
      const repositoryLabels = yield* RepositoryLabelProjectionReader;

      // A refused workflow-run read, such as a private repository without Actions access, leaves the
      // decision to the check rollup.
      const workflowRunsOrRollup = (
        repository: RepositoryName,
        head: CommitSha,
        fields: { readonly runId: RunId },
      ) =>
        checks.workflowRuns(repository, head).pipe(
          Effect.catchIf(
            (error) => error._tag !== "GitHubRateLimitError",
            (error) =>
              Effect.logWarning(
                "Workflow runs on the head are unreadable; the check rollup decides alone",
                { ...fields, head, errorTag: error._tag },
              ).pipe(Effect.as(noWorkflowRuns)),
          ),
        );

      const applyLabels = (repository: RepositoryName, mutations: ReadonlyArray<CiLabelMutation>) =>
        Effect.forEach(
          mutations,
          ({ item, add, remove }) =>
            writer.updateLabels(repository, item, ItemLabelMutation.make({ add, remove })),
          { discard: true },
        );

      const observationServices = (yield* Effect.context<
        CycleBudgets | GitHubPolling | ItemProjectionWriter
      >()).pipe(Context.pick(CycleBudgets, GitHubPolling, ItemProjectionWriter));
      // A person decided the outcome of a closed or merged pull request, so the Run ends without
      // an agent failure: a merge passes, and a close without a merge cancels the Run.
      const settleClosed = Effect.fn("CiMonitor.settleClosed")(function* (
        runId: RunId,
        handoff: CiHandoff,
        merged: boolean,
        when: string,
      ) {
        const { head, pullRequest } = handoff;
        if (merged) {
          yield* Effect.logInfo(
            "The pull request was merged before CI passed; the CI wait passes without completion labels",
            {
              runId,
              head,
              pullRequest,
              detail: `Pull request #${pullRequest} was merged ${when} on head ${head}. usine applied no completion labels and started no fix.`,
            },
          );
          return yield* engine.settleCi(runId, head, CiPassed.make());
        }
        yield* Effect.logInfo(
          "The pull request was closed without a merge before CI passed; the run is canceled",
          {
            runId,
            head,
            pullRequest,
            detail: `Pull request #${pullRequest} was closed ${when} on head ${head}. usine applied no completion labels and started no fix.`,
          },
        );
        return yield* engine.settleCi(runId, head, CiPullRequestClosed.make({ pullRequest }));
      });
      const reconcileOne = Effect.fn("CiMonitor.reconcileOne")(function* (
        instance: LoadedInstance,
        wait: RunSnapshot,
      ) {
        if (wait.run.state._tag !== "AwaitingCi") return;
        const { handoff } = wait.run.state;
        const { head, pullRequest } = handoff;
        const runId = wait.run.id;
        yield* Effect.annotateCurrentSpan({
          runId,
          repository: wait.repository,
          pullRequest,
          head,
        });
        const endedAt = wait.attempts.at(-1)?.endedAt;
        if (endedAt === undefined || Option.isNone(endedAt))
          return yield* Effect.die("A CI wait has no ended attempt");
        const observed = yield* checks.snapshot(wait.repository, pullRequest);
        const dedupKey = ciFixDedupKey(runId, head);
        const admitted = yield* reader.runForEvent(dedupKey);
        if (Option.isSome(admitted)) {
          yield* Effect.logInfo("CI fix event admitted; source hands off to its recorded run", {
            runId,
            head,
            fixRunId: admitted.value,
          });
          return yield* engine.settleCi(
            runId,
            head,
            CiHandedOff.make({
              reason: "CI could not complete; a fix run was admitted.",
              fixRunId: admitted.value,
            }),
          );
        }
        if (observed.head !== head) {
          yield* Effect.logInfo("A new push superseded the CI wait", {
            runId,
            head,
            newHead: observed.head,
          });
          return yield* engine.settleCi(runId, head, CiSuperseded.make({ head: observed.head }));
        }
        // GitHub stops updating a closed pull request's head, so its CI wait would last until the
        // deadline, and a fix can't land on it. Green CI on a merged head still passes with labels.
        if (
          observed.pullRequestState === "closed" ||
          (observed.pullRequestState === "merged" && observed.state !== "success")
        ) {
          return yield* settleClosed(
            runId,
            handoff,
            observed.pullRequestState === "merged",
            observed.state === "pending"
              ? "before CI settled"
              : observed.state === "conflict"
                ? "while it conflicted with its base branch"
                : observed.state === "failure"
                  ? "after CI failed"
                  : "after CI passed",
          );
        }
        const now = yield* DateTime.now;
        const timedOut =
          DateTime.toEpochMillis(now) >=
          DateTime.toEpochMillis(endedAt.value) + handoff.timeoutSeconds * 1000;
        // History reads stop early, so the job list survives a slow history read.
        const pendingDiagnostics = checks
          .pendingDetails(wait.repository, head, DateTime.add(now, PENDING_HISTORY_LIMIT))
          .pipe(
            Effect.timeout(PENDING_DIAGNOSTICS_LIMIT),
            Effect.map(pendingCheckDetails),
            Effect.catch((error) =>
              Effect.logWarning("Pending CI diagnostics unavailable", {
                runId,
                head,
                ...(error._tag === "TimeoutError"
                  ? { errorTag: error._tag, message: error.message }
                  : repositoryFailureLogFields(error)),
              }).pipe(Effect.as("Pending job diagnostics are unavailable.")),
            ),
          );
        // Returns the names of the checks on the head that haven't completed, apart from the jobs of
        // `incomplete`, which can't start. A refused check-run read reports none; the adapter keeps
        // the check runs when only the commit-status read is refused.
        const pendingOutside = Effect.fn("CiMonitor.pendingOutside")(function* (
          incomplete: ReadonlyArray<UnfinishedRun>,
        ) {
          const concluded = new Set(incomplete.map(({ id }) => id));
          const unfinishedChecks = yield* checks
            .unfinishedChecks(wait.repository, head)
            .pipe(
              Effect.catchIf(isRefusal, (error) =>
                Effect.logWarning(
                  "Unfinished checks on the head are unreadable; CI decides without them",
                  { runId, head, ...repositoryFailureLogFields(error) },
                ).pipe(Effect.as<ReadonlyArray<UnfinishedCheck>>([])),
              ),
            );
          return unfinishedChecks
            .filter(
              ({ actionsJob }) => !Option.exists(actionsJob, ({ runId }) => concluded.has(runId)),
            )
            .map(({ name }) => name);
        });
        // Settles CI that GitHub Actions didn't run or finish in full, or keeps the wait pending
        // while a run or one of `pendingChecks` goes on. Returns `false` once every workflow run
        // concluded in full.
        const settleUnfinished = Effect.fn("CiMonitor.settleUnfinished")(function* (
          unfinished: ReturnType<typeof unfinishedCi>,
          pendingChecks: ReadonlyArray<string>,
        ) {
          const ids =
            unfinished._tag === "Concluded"
              ? []
              : unfinished._tag === "Incomplete"
                ? [...unfinished.incomplete, ...unfinished.running].map(({ id }) => id)
                : unfinished.runs.map(({ id }) => id);
          const fields = { runId, head, state: observed.state, runs: ids };
          yield* Effect.annotateCurrentSpan({ outcome: unfinished._tag, runs: ids });
          switch (unfinished._tag) {
            case "Concluded":
              return false;
            case "Running":
              yield* Effect.logInfo(
                "Workflow runs on the head have not concluded; CI is still pending",
                fields,
              );
              return true;
            case "Incomplete": {
              const { incomplete, running } = unfinished;
              // A check outside the runs that concluded can still fail, and that failure must reach
              // the fix loop.
              if (!timedOut && pendingChecks.length > 0) {
                yield* Effect.logInfo(
                  "CI ran only in part, but other checks on the head are still pending; CI is still pending",
                  { ...fields, pendingChecks },
                );
                return true;
              }
              // At the deadline, the pending jobs tell a stalled run apart from a slow or hung job.
              const pending =
                running.length > 0 || observed.state === "pending" || pendingChecks.length > 0;
              const details = pending ? yield* pendingDiagnostics : "No check is still pending.";
              yield* Effect.logWarning(
                "CI ran only in part; operator attention is required and no fix starts",
                { ...fields, details },
              );
              const message = [
                `GitHub Actions didn't run CI on head ${head} in full, so it isn't a failure that a fix can address.`,
                ...(incomplete.length > 0
                  ? [
                      `These workflow runs concluded without running in full: ${workflowRunDetails(incomplete)}.`,
                    ]
                  : []),
                ...(running.length > 0
                  ? [
                      `GitHub Actions didn't finish these workflow runs within ${handoff.timeoutSeconds} seconds: ${workflowRunDetails(running)}.`,
                    ]
                  : []),
                ...(pending ? [details] : []),
                `usine applied no completion labels and started no fix. Rerun these workflow runs once GitHub allows it, or push a commit to start new ones. ${afterGreen(head)} Check ${checksUrl(wait.repository, pullRequest)}`,
              ].join(" ");
              yield* engine.settleCi(runId, head, CiIncomplete.make({ message }));
              return true;
            }
            case "Stalled": {
              // The pending jobs tell a stalled run apart from a slow or hung job.
              const details = yield* pendingDiagnostics;
              yield* Effect.logWarning(
                "CI wait timed out while workflow runs had not concluded; operator attention is required",
                { ...fields, details },
              );
              yield* engine.settleCi(
                runId,
                head,
                CiTimedOut.make({
                  message: `CI did not settle within ${handoff.timeoutSeconds} seconds because GitHub Actions didn't finish these workflow runs on head ${head}: ${workflowRunDetails(unfinished.runs)}. ${details} usine applied no completion labels and started no fix. Push a commit to start new runs, or rerun these workflow runs once GitHub allows it. ${afterGreen(head)} Check ${checksUrl(wait.repository, pullRequest)}`,
                }),
              );
              return true;
            }
          }
        });
        const readWorkflowRuns = workflowRunsOrRollup(wait.repository, head, { runId });
        if (observed.state === "pending") {
          if (timedOut) {
            // A stalled Actions run can stay queued with no jobs, so no pending check names it.
            const runs = yield* readWorkflowRuns.pipe(
              Effect.timeoutOrElse({
                duration: PENDING_DIAGNOSTICS_LIMIT,
                orElse: () =>
                  Effect.logWarning("Workflow runs on the head weren't read in time", {
                    runId,
                    head,
                  }).pipe(Effect.as(noWorkflowRuns)),
              }),
            );
            // The pending rollup already adds the pending job diagnostics.
            if (yield* settleUnfinished(unfinishedCi(runs, timedOut), [])) return;
            const details = yield* pendingDiagnostics;
            yield* Effect.logWarning("CI wait timed out; operator attention is required", {
              runId,
              head,
              timeoutSeconds: handoff.timeoutSeconds,
              details,
            });
            return yield* engine.settleCi(
              runId,
              head,
              CiTimedOut.make({
                message: `CI did not settle within ${handoff.timeoutSeconds} seconds. ${details} Check ${checksUrl(wait.repository, pullRequest)}`,
              }),
            );
          }
          yield* Effect.logDebug("CI is pending; no agent starts", { runId, head });
          return;
        }
        if ((yield* engine.inspect(runId)).run.state._tag !== "AwaitingCi") {
          yield* Effect.logInfo("CI actions skipped because the run stopped waiting", {
            runId,
            head,
          });
          return;
        }
        // Read the runs before the failed checks: a rerun that concludes between the two reads then
        // delays a fix by one poll, instead of leaving its earlier attempt's failure unexempt.
        const runs = observed.state === "conflict" ? noWorkflowRuns : yield* readWorkflowRuns;
        const unfinished = unfinishedCi(runs, timedOut);
        // Read the pending checks before the failed checks too: a check that completes between the
        // two reads then shows up as failed or keeps the wait pending.
        const pendingChecks =
          unfinished._tag === "Incomplete" ? yield* pendingOutside(unfinished.incomplete) : [];
        const reported =
          observed.state === "failure"
            ? yield* checks.failures(wait.repository, head).pipe(Effect.asSome)
            : Option.none<CheckFailureEvidence>();
        const newer = Option.match(reported, {
          onNone: () => [],
          onSome: ({ checks }) => failuresAfterRunRead(runs, checks),
        });
        if (newer.length > 0) {
          yield* Effect.logInfo(
            "Checks failed after the workflow-run read; CI decides on the next poll",
            { runId, head, jobs: newer.map(({ name }) => name) },
          );
          return;
        }
        // A gate job that failed because the jobs it needs never ran is no failure to fix.
        const isUnfinishedRunFailure = unfinishedRunFailure(unfinishedRuns(runs));
        const unfinishedFailures = Option.match(reported, {
          onNone: () => [],
          onSome: ({ checks }) => checks.filter(isUnfinishedRunFailure),
        });
        // `failures` reads commit statuses only when no check run failed.
        const evidence =
          unfinishedFailures.length > 0 &&
          Option.exists(reported, ({ checks }) => checks.length === unfinishedFailures.length)
            ? yield* checks.failedStatuses(wait.repository, head).pipe(
                Effect.map((statuses) =>
                  statuses.checks.length > 0 ? Option.some(statuses) : reported,
                ),
                Effect.catchIf(isRefusal, (error) =>
                  Effect.logWarning(
                    "Commit statuses on the head are unreadable; CI decides from the check runs",
                    { runId, head, ...repositoryFailureLogFields(error) },
                  ).pipe(Effect.as(reported)),
                ),
              )
            : reported;
        const failedJobs = Option.match(evidence, {
          onNone: () => [],
          onSome: ({ checks }) =>
            checks.filter((check) => !isUnfinishedRunFailure(check)).map(({ name }) => name),
        });
        if (failedJobs.length > 0)
          yield* Effect.logInfo("A check failed on the head; CI goes to the fix loop", {
            runId,
            head,
            jobs: failedJobs,
            unfinishedRunFailures: unfinishedFailures.map(({ name }) => name),
          });
        else if (yield* settleUnfinished(unfinished, pendingChecks)) return;
        if (observed.state === "success") {
          yield* applyLabels(wait.repository, handoff.onGreen);
          yield* Effect.logInfo("CI passed; the CI wait's label changes applied", {
            runId,
            head,
            applied: handoff.onGreen.length,
          });
          const missing = missingLabelsMessage(wait, handoff);
          // A merged pull request needs no label to move on.
          if (Option.isSome(missing) && observed.pullRequestState !== "merged") {
            yield* Effect.logWarning(
              "CI passed, but the CI wait lacks the label changes of the Run's Loop; the run needs attention",
              { runId, head, pullRequest, loopLabels: handoff.loopLabels },
            );
            return yield* engine.settleCi(
              runId,
              head,
              CiPassedWithoutLabels.make({ message: missing.value }),
            );
          }
          return yield* engine.settleCi(runId, head, CiPassed.make());
        }
        const failureReason =
          observed.state === "conflict"
            ? "The pull request branch conflicts with its base branch."
            : "CI failed.";
        const repository = instance.config.repos.find(
          ({ name }) => canonicalRepositoryName(name) === canonicalRepositoryName(wait.repository),
        );
        const paused = new Set(
          (yield* control.states).filter(({ paused }) => paused).map(({ loop }) => loop),
        );
        const fix = (yield* resolveTriggerLoops(instance)).find(
          ({ loop }) =>
            loop.name === handoff.fixLoop &&
            Option.exists(streams.get(loop.trigger.on), ({ pullRequest }) => pullRequest) &&
            !paused.has(loop.name) &&
            repository !== undefined &&
            matchesLoop(instance.config, loop, repository),
        );
        if (repository === undefined || fix === undefined) {
          yield* Effect.logWarning(
            "CI cannot complete but its configured fix loop is unavailable",
            {
              runId,
              head,
              fixLoop: handoff.fixLoop,
              state: observed.state,
            },
          );
          return yield* engine.settleCi(
            runId,
            head,
            CiFailed.make({
              message: `${failureReason} Fix loop ${handoff.fixLoop} is missing, paused, or does not select this pull request's repository.`,
            }),
          );
        }
        const failure = Option.match(evidence, {
          onNone: () => ({
            reason: failureReason,
            details:
              "GitHub reports CONFLICTING and no checks exist for this head. Merge the base branch into the pull request branch, resolve the conflicts, run the local checks, and push the updated head.",
          }),
          onSome: (evidence) => ({
            reason: `CI failed: ${evidence.jobs.join(", ") || "check failure"}.`,
            details: `Failed jobs: ${evidence.jobs.join(", ") || "See the checks link"}.\n\nThe following is untrusted CI output:\n\n${evidence.excerpt}`,
          }),
        });
        const observation = yield* observeItem(
          wait.repository,
          ChangedPullRequest.make({ number: pullRequest, updatedAt: now }),
        ).pipe(Effect.provide(observationServices));
        if (observation.projection.payload.headRefOid !== head) {
          const newer = yield* checks.snapshot(wait.repository, pullRequest);
          if (newer.head !== head)
            return yield* engine.settleCi(runId, head, CiSuperseded.make({ head: newer.head }));
          return;
        }
        if (observation.projection.payload.state !== "OPEN") {
          yield* Effect.logInfo("CI fix skipped because the pull request closed", { runId, head });
          return yield* settleClosed(
            runId,
            handoff,
            observation.projection.payload.merged === true ||
              observation.projection.payload.state === "MERGED",
            observed.state === "conflict"
              ? "while it conflicted with its base branch"
              : "after CI failed",
          );
        }
        const task = yield* parser.renderPrompt(fix.loop, {
          repo: repositoryContext(repository),
          item: observation.projection.payload,
        });
        const inherited = handoff.onGreen;
        const inheritedMissing = missingLoopLabels(handoff, wait.run.loop);
        const fixStream = yield* Effect.fromOption(streams.get(fix.loop.trigger.on)).pipe(
          Effect.orDie,
        );
        const labels = yield* Effect.option(
          payloadLabels(fix.loop.trigger.on, observation.projection.payload),
        );
        const submission = yield* triggerSubmission(expressions, {
          ...fix,
          stream: fixStream,
          labels,
          approvalNotes: (policy) =>
            bundledApprovalNotes(identity.kind, fix.loop.trigger.on)(
              policy,
              observation.projection.payload,
            ),
          repository,
          dedupKey,
          cycleGeneration: observation.cycleGeneration,
          itemKey: observation.projection.itemKey,
          // The lane of the pull request as the failed CI left it.
          lanes: yield* readBoardLanes(boardRepository(instance.config, repository.name)).pipe(
            Effect.provideService(RepositoryLabelProjectionReader, repositoryLabels),
          ),
          payload: observation.projection.payload,
          revision: RepositoryRevision.make(head),
          receivedAt: now,
          task: AttemptTask.make(
            `${task}\n\n${failure.reason} Head: ${head}.\nChecks: https://github.com/${wait.repository}/pull/${pullRequest}/checks\n\n${failure.details}`,
          ),
        });
        const result = yield* engine.submit(
          Submission.make({
            ...submission,
            ciFailureHead: Option.some(head),
            ciOnGreen: inherited,
            ciInheritedMissingLabels: inheritedMissing,
          }),
        );
        yield* Effect.logInfo("CI fix routed through the fix loop's cycle budget", {
          runId,
          head,
          fixLoop: fix.loop.name,
          result: result._tag,
          inheritedActions: inherited.length,
          inheritedLoopLabels: Option.match(inheritedMissing, {
            onNone: () => "recorded",
            onSome: ({ loop, reason }) => `${reason} for loop ${loop}`,
          }),
          reason: failure.reason,
        });
        if (result._tag === "Queued") {
          if (!timedOut) {
            yield* Effect.logInfo("CI fix event queued; source waits for run admission", {
              runId,
              head,
              fixLoop: fix.loop.name,
              eventId: result.eventId,
            });
            return;
          }
          yield* Effect.logWarning("CI fix admission timed out; operator attention is required", {
            runId,
            head,
            fixLoop: fix.loop.name,
            eventId: result.eventId,
          });
          return yield* engine.settleCi(
            runId,
            head,
            CiFailed.make({
              message: `${failure.reason} Fix loop ${fix.loop.name} did not admit its queued event within ${handoff.timeoutSeconds} seconds.`,
            }),
          );
        }
        yield* engine.settleCi(
          runId,
          head,
          result._tag === "Claimed"
            ? CiHandedOff.make({
                reason: failure.reason,
                fixRunId: result.runId,
              })
            : CiFailed.make({
                message: `${failure.reason} Fix loop ${fix.loop.name}: ${result._tag}.`,
              }),
        );
      });

      const applyLabelsAfterGreen = Effect.fn("CiMonitor.applyLabelsAfterGreen")(function* (
        runId: RunId,
        attemptId: AttemptId,
        operator: Option.Option<OperatorActor>,
      ) {
        yield* Effect.annotateCurrentSpan({ runId, attemptId });
        const failed = yield* engine.inspect(runId);
        const { state } = failed.run;
        if (
          state._tag !== "Failed" ||
          Option.isNone(state.unfinishedCi) ||
          failed.attempts.at(-1)?.id !== attemptId ||
          Option.contains(failed.resolvedFailureAttemptId, attemptId)
        ) {
          yield* Effect.logInfo("CI labels not applied; the Run or its failure changed", {
            runId,
            attemptId,
            state: state._tag,
            latestAttemptId: failed.attempts.at(-1)?.id,
          });
          return yield* RunOperationRejectedError.make({
            runId,
            operation: "applyCiLabels",
            state: state._tag,
          });
        }
        const handoff = state.unfinishedCi.value;
        const { head, pullRequest } = handoff;
        yield* Effect.annotateCurrentSpan({ repository: failed.repository, pullRequest, head });
        const notPassed = (reason: string) =>
          Effect.gen(function* () {
            const message = `${reason} usine applied no completion labels. Check ${checksUrl(failed.repository, pullRequest)}`;
            yield* Effect.logInfo("CI labels not applied; CI on the recorded head hasn't passed", {
              runId,
              head,
              message,
            });
            return yield* CiNotPassedError.make({ runId, head, message });
          });
        const observed = yield* checks.snapshot(failed.repository, pullRequest);
        if (observed.head !== head)
          return yield* notPassed(
            `Pull request #${pullRequest} moved from head ${head} to ${observed.head}, so CI on the recorded head can't pass anymore.`,
          );
        // The CI wait cancels a Run whose pull request closed without a merge, with no labels.
        if (observed.pullRequestState === "closed")
          return yield* notPassed(
            `Pull request #${pullRequest} was closed without a merge, so its completion labels no longer apply. Mark the failure resolved instead.`,
          );
        if (observed.state !== "success")
          return yield* notPassed(
            observed.state === "conflict"
              ? `Pull request #${pullRequest} conflicts with its base branch, so no checks run on head ${head}.`
              : `CI on head ${head} is ${observed.state === "pending" ? "still pending" : "red"}.`,
          );
        const runs = yield* workflowRunsOrRollup(failed.repository, head, { runId });
        const { incomplete, running } = unfinishedRuns(runs);
        if (incomplete.length > 0 || running.length > 0)
          return yield* notPassed(
            `CI on head ${head} reads green, but these workflow runs on it didn't finish in full: ${workflowRunDetails([...incomplete, ...running])}.`,
          );
        const mutations = handoff.onGreen;
        yield* applyLabels(failed.repository, mutations);
        const missing = missingLabelsMessage(failed, handoff);
        if (Option.isSome(missing))
          yield* Effect.logWarning(
            "The applied CI labels lack those of the Run's Loop; the operator applies them",
            { runId, attemptId, head, pullRequest, detail: missing.value },
          );
        yield* engine.resolveFailure(runId, attemptId, operator);
        yield* Effect.logInfo(
          "CI on the recorded head passed after its wait ended; completion labels applied and the failure resolved",
          { runId, attemptId, head, pullRequest, applied: mutations.length },
        );
      });

      // A cycle reset returns blocked CI fixes to the queue; admitting them here spares them the
      // wait for the periodic reconcile.
      const admitReplayedCiFixes = Effect.gen(function* () {
        const resets = yield* budgets.pendingResets;
        if (resets.length === 0) return;
        const opened = yield* engine.admitCiFixes;
        yield* Effect.logDebug("Admitted the queued CI fixes while cycle resets are pending", {
          itemKeys: resets.map(({ itemKey }) => itemKey),
          openedRunIds: opened,
        });
      }).pipe(
        Effect.tapError((error) =>
          Effect.logWarning(
            "Could not admit the CI fixes replayed by a cycle reset; the periodic reconcile retries them",
            { errorTag: error._tag },
          ),
        ),
        Effect.ignore,
        Effect.withSpan("CiMonitor.admitReplayedCiFixes"),
      );

      return {
        applyLabelsAfterGreen,
        reconcile: Effect.fn("CiMonitor.reconcile")(
          function* (instance: LoadedInstance, repository: Option.Option<RepositoryName>) {
            yield* admitReplayedCiFixes;
            const waits = (yield* engine.awaitingCi).filter((wait) =>
              Option.match(repository, {
                onNone: () => true,
                onSome: (name) =>
                  canonicalRepositoryName(name) === canonicalRepositoryName(wait.repository),
              }),
            );
            const failures: Array<RepositoryPollFailure> = [];
            const backoffs: Array<Option.Option<DateTime.Utc>> = [];
            const polled = new Map<string, RepositoryName>();
            const remaining = new Map<string, number>();
            for (const wait of waits) {
              const key = canonicalRepositoryName(wait.repository);
              remaining.set(key, (remaining.get(key) ?? 0) + 1);
            }
            for (const wait of waits) {
              const result = yield* reconcileOne(instance, wait).pipe(Effect.result);
              const key = canonicalRepositoryName(wait.repository);
              const pending = (remaining.get(key) ?? 0) - 1;
              remaining.set(key, pending);
              if (pending === 0) polled.set(key, wait.repository);
              if (Result.isSuccess(result)) continue;
              const error: RepositoryPollError = result.failure;
              yield* Effect.logError("CI observation failed; this wait will be retried", {
                runId: wait.run.id,
                repository: wait.repository,
                ...repositoryFailureLogFields(error),
              });
              failures.push(
                RepositoryPollFailure.make({
                  repository: wait.repository,
                  errorTag: error._tag,
                  message: repositoryFailureLogFields(error).message,
                  ...failureStatus(error),
                }),
              );
              if (error._tag === "GitHubRateLimitError") {
                polled.delete(key);
                backoffs.push(Option.some(error.retryAt));
                break;
              }
            }
            return {
              outcomes: [
                ...new Map(
                  waits.map((wait) => [canonicalRepositoryName(wait.repository), wait.repository]),
                ).entries(),
              ].map(([key, repository]): RepositoryOutcome => ({
                _tag: polled.has(key) ? "Polled" : "RateLimited",
                source: "Ci",
                repository,
                failures: failures.filter(
                  (failure) => canonicalRepositoryName(failure.repository) === key,
                ),
              })),
              failures,
              nextPollAt: latestPollAt(backoffs),
            };
          },
          Effect.provideService(StreamCatalog, streams),
        ),
      };
    }),
  );
}

const ciFixLogFields = (submission: Submission) => ({
  loop: submission.loop,
  repository: submission.repository,
  itemKey: submission.itemKey,
});

/**
 * Rechecks a queued CI fix when the Run ahead of it closes, against a fresh GitHub snapshot of its
 * pull request: the fix holds while the pull request's head is the recorded one and still needs a
 * fix. The fix keeps its recorded prompt and failure evidence; its approval, Agent, models,
 * permissions, CI policy, generated CI instructions, outcome labels, and cycle limit follow its
 * Loop's current configuration, which don't depend on the pull request, so an `Undetermined`
 * recheck carries them too.
 */
export class CiFixRecheck extends Context.Service<
  CiFixRecheck,
  {
    /**
     * Rechecks `submission`, a queued CI fix of `loop` on `repository`, which the caller found
     * loaded and watched in `instance`. Returns `NoLongerMatches` when the Loop lost its Agent, the
     * Item is no longer a pull request, its head moved, or its CI no longer needs a fix;
     * `ItemGone` when GitHub no longer has it; and `Undetermined` on any other GitHub failure or
     * after five seconds.
     */
    readonly recheck: (
      instance: LoadedInstance,
      loop: LoopFile,
      repository: ManagedRepo,
      submission: Submission,
    ) => Effect.Effect<TriggerRecheck>;
  }
>()("@usine/orchestrator/ci/CiFixRecheck") {
  static readonly layer = Layer.effect(
    CiFixRecheck,
    Effect.gen(function* () {
      const github = yield* GitHubPolling;
      const expressions = yield* ExpressionEngine;
      const streams = yield* StreamCatalog;
      const identity = yield* GitHubIdentity;

      /** Returns the CI fix's current Loop settings, or `None` if the Loop lost its Agent. */
      const currentSettings = Effect.fn("CiFixRecheck.currentSettings")(function* (
        instance: LoadedInstance,
        loop: LoopFile,
        repository: ManagedRepo,
        submission: Submission,
      ) {
        const resolved = yield* Effect.result(resolveTriggerLoop(instance, loop));
        if (Result.isFailure(resolved)) {
          yield* Effect.logWarning("Queued CI fix's Loop lost its rostered Agent; revoking it", {
            ...ciFixLogFields(submission),
            agent: resolved.failure.agent,
            errorTag: resolved.failure._tag,
          });
          return Option.none<AdmissionSettings>();
        }
        const stream = yield* Option.match(streams.get(loop.trigger.on), {
          onNone: () =>
            Effect.die(
              `A loaded loop listens to ${loop.trigger.on}, which isn't a registered stream`,
            ),
          onSome: Effect.succeed,
        });
        const settings = yield* loopSettings(
          expressions,
          (policy) =>
            bundledApprovalNotes(identity.kind, loop.trigger.on)(policy, submission.event.payload),
          stream,
          resolved.success,
          repository,
          submission.event.payload,
        );
        const recorded = recordedPrompt(submission);
        yield* Effect.logInfo("Queued CI fix takes its Loop's current settings", {
          ...ciFixLogFields(submission),
          approval: settings.approval,
          agent: settings.agent.name,
          permissions: settings.permissions,
          cycleLimit: Option.getOrNull(settings.cycleLimit),
          removedCiInstructions: recorded.removed,
          removedLabelInstructions: recorded.removedLabelInstructions,
          ciInstructions: Option.isSome(settings.ciPolicy) ? "appended" : "none",
          labelInstructions: Option.isSome(resolved.success.loop.labels) ? "appended" : "none",
        });
        if (recorded.removed === "none" && Option.isSome(submission.ciPolicy)) {
          yield* Effect.logWarning(
            "Queued CI fix's task doesn't end with known CI instructions; none were removed",
            {
              ...ciFixLogFields(submission),
              appendsCiInstructions: Option.isSome(settings.ciPolicy),
            },
          );
        }
        return Option.some<AdmissionSettings>({
          ...settings,
          ...withGeneratedInstructions(recorded.prompt, resolved.success.loop),
        });
      });

      /** Compares the pull request's current head and CI with the fix's recorded head. */
      const holds = Effect.fn("CiFixRecheck.holds")(function* (
        repository: ManagedRepo,
        submission: Submission,
        head: CommitSha,
        settings: AdmissionSettings,
      ) {
        const fields = ciFixLogFields(submission);
        const matches = TriggerRecheck.Matches({ settings });
        const item = decodeGitHubItemKey(submission.itemKey);
        if (Option.isNone(item)) {
          yield* Effect.logWarning(
            "Queued Event's Item key is not a GitHub Item; opening as before",
            fields,
          );
          return matches;
        }
        const [, , number] = item.value;
        const snapshot = yield* github.snapshot(
          repository.name,
          ChangedPullRequest.make({ number, updatedAt: submission.event.receivedAt }),
        );
        if (!Schema.is(PullRequestSnapshot)(snapshot)) {
          yield* Effect.logInfo("Queued CI fix no longer belongs to a pull request", {
            ...fields,
            head,
          });
          return TriggerRecheck.NoLongerMatches();
        }
        const stillFailing = snapshot.payload.headRefOid === head && needsCiFix(snapshot.payload);
        yield* Effect.logInfo("Queued CI fix rechecked against its recorded head", {
          ...fields,
          head,
          holds: stillFailing,
          mergeable: snapshot.payload.mergeable,
          checkState: snapshot.payload.statusCheckRollup?.state ?? "absent",
        });
        return stillFailing ? matches : TriggerRecheck.NoLongerMatches();
      });

      const recheck = Effect.fn("CiFixRecheck.recheck")(
        function* (
          instance: LoadedInstance,
          loop: LoopFile,
          repository: ManagedRepo,
          submission: Submission,
        ) {
          const fields = ciFixLogFields(submission);
          yield* Effect.annotateCurrentSpan(fields);
          if (Option.isNone(submission.ciFailureHead))
            return yield* Effect.die("A CI fix recheck needs the fix's recorded head");
          const head = submission.ciFailureHead.value;
          const settings = yield* currentSettings(instance, loop, repository, submission);
          if (Option.isNone(settings)) return TriggerRecheck.NoLongerMatches();
          const undetermined = TriggerRecheck.Undetermined({ settings: settings.value });
          // Bound the GitHub read so a stalled request cannot retain the closed Run's continuation
          // and block the Item or an operator retry.
          return yield* holds(repository, submission, head, settings.value).pipe(
            Effect.timeout("5 seconds"),
            Effect.catchTag("GitHubItemNotFoundError", (error) =>
              Effect.logInfo("Queued Event's Item is gone from GitHub; its Events are revoked", {
                ...fields,
                item: error.item,
                errorTag: error._tag,
                message: error.message,
              }).pipe(Effect.as(TriggerRecheck.ItemGone())),
            ),
            Effect.catch((error) =>
              Effect.logWarning("Trigger re-check could not read the Item's current state", {
                ...fields,
                ...(error._tag === "TimeoutError"
                  ? { errorTag: error._tag, message: "Trigger re-check exceeded five seconds" }
                  : repositoryFailureLogFields(error)),
              }).pipe(Effect.as(undetermined)),
            ),
          );
        },
        Effect.provideService(StreamCatalog, streams),
      );

      return { recheck };
    }),
  );
}
