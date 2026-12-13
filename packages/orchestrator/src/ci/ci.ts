import { BoundEffect, GITHUB_LABELS } from "@usine/core/effect";
import { PullRequestNumber, rawItemRef } from "@usine/core/item";
import { distinctEffects } from "@usine/core/ci";
import { CodeHost } from "@usine/executor";
import { workContext } from "../credentials.ts";
import { ConfigParser } from "@usine/config/parser";
import type { LoadedInstance } from "@usine/config/instance";
import { matchesLoop } from "@usine/config/project";
import { AttemptTask } from "@usine/core/attempt";
import {
  CiFailed,
  type CiHandoff,
  CiHandedOff,
  CiIncomplete,
  WorkflowRunId,
  type WorkflowRerun,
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
import { RepositoryLabelProjectionReader } from "@usine/engine/repository-label-projection";
import { RunReader, type RunSnapshot } from "@usine/engine/run-reader";
import { ExpressionEngine } from "@usine/expression/expression-engine";
import {
  type CheckFailureEvidence,
  GitHubChecks,
  HeadWorkflowRunState,
  type UnfinishedCheck,
} from "@usine/github/checks";
import { EffectRunner } from "@usine/engine/effects";
import { GitHubApiError } from "@usine/github/github-app";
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
  readBoardLanes,
  resolveTriggerLoops,
  triggerSubmission,
} from "../trigger-submission.ts";
import { type RepositoryPollError, repositoryFailureLogFields } from "../repository-failure.ts";
import { RepositoryPollFailure } from "@usine/api/needs";
import { failureStatus, latestPollAt } from "@usine/github/failure";
import type { RepositoryOutcome } from "@usine/github/failure-streaks";
import {
  gitHubPluginName,
  gitHubSettledAt,
  issueStreamName,
  pullRequestStreamName,
} from "@usine/github/items";
import { gitHubItemKey } from "@usine/github/item";
import { itemApprovalNotes, payloadLabels } from "../item-labels.ts";
import { EffectRegistry } from "@usine/config/effect";
import { StreamCatalog } from "@usine/config/stream";
import {
  failuresAfterRunRead,
  pendingCheckDetails,
  type UnfinishedRun,
  unfinishedCi,
  unfinishedRunFailure,
  unfinishedRuns,
  workflowRunDetails,
} from "./workflow-runs.ts";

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
        "unbound",
        () =>
          `usine couldn't prepare every CI effect for loop ${loop}${chain} when its attempt ended`,
      ),
      Match.when(
        "unrecorded",
        () =>
          `an earlier version of usine recorded the CI wait of loop ${loop}${chain} and read its ci.on_green only when CI passed, and ci.on_green was removed`,
      ),
      Match.exhaustive,
    );
    if (reason === "unbound")
      return `CI passed on head ${head}, but ${why}. Check the attempt's effect history, apply the missing changes by hand, then mark the failure resolved.`;
    return `CI passed on head ${head}, and usine applied the ${handoff.onGreen.length} label changes that the CI wait recorded, but ${why}. Apply loop ${loop}'s labels to pull request #${pullRequest} or its issue by hand, then mark the failure resolved. Pull request: ${pullRequestUrl(wait.repository, pullRequest)}`;
  });
};

/** Legacy waits store the item number without its repository or item reference. */
const greenEffects = (repository: RepositoryName, handoff: CiHandoff) =>
  distinctEffects(
    handoff.onGreen.map((bound) => {
      if (bound.effect !== GITHUB_LABELS || Option.isSome(bound.target)) return bound;
      const decoded = Schema.decodeUnknownOption(Schema.JsonObject)(bound.args);
      if (Option.isNone(decoded)) return bound;
      const args = decoded.value;
      if (!Schema.is(PullRequestNumber)(args.item)) return bound;
      const stream = args.item === handoff.pullRequest ? pullRequestStreamName : issueStreamName;
      return BoundEffect.make({
        effect: bound.effect,
        args: { repository, ...args },
        target: Option.some(
          rawItemRef(gitHubItemKey(repository, args.item), gitHubPluginName, stream),
        ),
      });
    }),
  );

const afterGreen = (head: CommitSha) =>
  `After CI on head ${head} passes, apply the completion labels from Needs attention.`;

/**
 * CI on the recorded head of a failed CI wait hasn't passed, or its pull request closed without a
 * merge, so its completion labels stay unapplied.
 */
export class CiNotPassedError extends Schema.TaggedError<
  CiNotPassedError,
  Brand.Brand<"@usine/orchestrator/ci/ci/CiNotPassedError">
>("@usine/orchestrator/CiNotPassedError")("CiNotPassedError", {
  runId: RunId,
  head: CommitSha,
  /** An operator-facing explanation of what CI on the head still lacks. */
  message: Schema.NonEmptyString,
}) {}

const PENDING_DIAGNOSTICS_LIMIT = "10 seconds";
const PENDING_HISTORY_LIMIT = { seconds: 7 };

const noWorkflowRuns = HeadWorkflowRunState.make({ failed: [], running: [] });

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
    repository: Option.some(repository),
    source: gitHubPluginName,
    stream: changed._tag === "ChangedIssue" ? issueStreamName : pullRequestStreamName,
    ordinal: changed.number,
    settledAt: gitHubSettledAt(snapshot.payload),
    contentHash: ItemContentHash.make(snapshot.contentHash),
    payload: snapshot.payload,
  });
  yield* items.upsert(projection);
  yield* Effect.logDebug("Fetched changed-item snapshot", {
    repository,
    item: projection.ordinal,
    stream: projection.stream,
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
    /** Reruns the workflow on GitHub and watches matching incomplete waits again. */
    readonly rerunWorkflow: (
      request: WorkflowRerun,
    ) => Effect.Effect<void, GitHubError | RunEngineError>;
    readonly reconcile: (
      instance: LoadedInstance,
      repository: Option.Option<RepositoryName>,
    ) => Effect.Effect<
      {
        /** Settled observations and paused repositories with persisted CI waits. */
        readonly outcomes: ReadonlyArray<RepositoryOutcome<RepositoryPollFailure>>;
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
>()("@usine/orchestrator/ci/ci/CiMonitor") {
  static readonly layer = Layer.effect(
    CiMonitor,
    Effect.gen(function* () {
      const engine = yield* RunEngine;
      const streams = yield* StreamCatalog;
      const registry = yield* EffectRegistry;
      const codeHost = yield* CodeHost;
      const budgets = yield* CycleBudgets;
      const reader = yield* RunReader;
      const checks = yield* GitHubChecks;
      const effects = yield* EffectRunner;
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

      const refusal = ({ message }: { readonly message: string }) =>
        GitHubApiError.make({ operation: "update-item-labels", status: Option.none(), message });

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
                `usine applied no completion labels and started no fix. Rerun these workflow runs once GitHub allows it, or push a commit to start new ones. When you rerun through usine, it watches this head again and applies the completion labels if CI passes. For a rerun outside usine, apply the labels from Needs attention. Check ${checksUrl(wait.repository, pullRequest)}`,
              ].join(" ");
              yield* engine.settleCi(
                runId,
                head,
                CiIncomplete.make({
                  message,
                  workflowRunIds: ids.map((id) => WorkflowRunId.make(id)),
                }),
              );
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
          yield* effects
            .green(wait, greenEffects(wait.repository, handoff), "ci", handoff.pullRequest)
            .pipe(Effect.mapError(refusal));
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
          repo: yield* workContext(repository),
          item: observation.projection.payload,
        });
        const inherited = greenEffects(wait.repository, handoff);
        const inheritedMissing = missingLoopLabels(handoff, wait.run.loop);
        const fixStream = yield* Effect.fromOption(streams.get(fix.loop.trigger.on)).pipe(
          Effect.orDie,
        );
        const labels = yield* Effect.option(
          payloadLabels(fix.loop.trigger.on, observation.projection.payload),
        );
        const submission = yield* triggerSubmission(expressions, {
          source: observation.projection.source,
          factoryDepth: wait.factoryDepth,
          subject: Option.some(
            rawItemRef(
              observation.projection.itemKey,
              observation.projection.source,
              observation.projection.stream,
            ),
          ),
          ...fix,
          stream: fixStream,
          labels,
          approvalNotes: (policy) =>
            itemApprovalNotes(identity.kind, fix.loop.trigger.on)(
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
        automatic: boolean = false,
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
        // An old green rollup can outlive a workflow failure. A rerun needs a fresh Actions read.
        const runs = automatic
          ? yield* checks.workflowRuns(failed.repository, head)
          : yield* workflowRunsOrRollup(failed.repository, head, { runId });
        const { incomplete, running } = unfinishedRuns(runs);
        if (incomplete.length > 0 || running.length > 0)
          return yield* notPassed(
            `CI on head ${head} reads green, but these workflow runs on it didn't finish in full: ${workflowRunDetails([...incomplete, ...running])}.`,
          );
        if (automatic && runs.failed.length > 0)
          return yield* notPassed("GitHub Actions still reports failed or canceled workflows.");
        const mutations = greenEffects(failed.repository, handoff);
        yield* effects
          .green(failed, mutations, automatic ? "ci" : "operator", pullRequest)
          .pipe(Effect.mapError(refusal));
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

      const reconcileWait = Effect.fn("CiMonitor.reconcileWait")(function* (
        instance: LoadedInstance,
        wait: RunSnapshot,
      ) {
        if (wait.run.state._tag !== "Failed") return yield* reconcileOne(instance, wait);
        const attempt = wait.attempts.at(-1);
        const runId = wait.run.id;
        yield* Effect.annotateCurrentSpan({ runId, repository: wait.repository });
        if (
          attempt === undefined ||
          !instance.config.projects.some((project) => project.includes(wait.repository))
        ) {
          yield* Effect.logInfo("Skipped workflow rerun with no current attempt or project", {
            runId,
          });
          return;
        }
        yield* applyLabelsAfterGreen(runId, attempt.id, Option.none(), true).pipe(
          Effect.catchTags({
            CiNotPassedError: () => Effect.void,
            RunOperationRejectedError: () => Effect.void,
          }),
        );
      });

      // A cycle reset returns blocked CI fixes to the queue; admitting them here spares them the
      // wait for the periodic reconcile. Polling acknowledges a reset only once it is seen, so the
      // fixes are admitted before the reset's item is read again. A reset is marked seen even when
      // the admission fails: the engine's periodic reconcile retries it.
      const admitReplayedCiFixes = Effect.gen(function* () {
        const unseen = (yield* budgets.pendingResets).filter(({ ciSeen }) => !ciSeen);
        if (unseen.length === 0) return;
        const itemKeys = unseen.map(({ itemKey }) => itemKey).join(", ");
        yield* engine.admitCiFixes.pipe(
          Effect.tap((opened) =>
            Effect.logInfo("Admitted the queued CI fixes of the cycle resets that are pending", {
              itemKeys,
              openedRunIds: opened.join(", "),
            }),
          ),
          Effect.catch((error) =>
            Effect.logWarning(
              "Could not admit the CI fixes replayed by a cycle reset; the periodic reconcile retries them",
              { itemKeys, errorTag: error._tag },
            ),
          ),
        );
        yield* budgets.markResetsSeen(unseen);
      }).pipe(
        Effect.tapError((error) =>
          Effect.logWarning(
            "Could not record that the CI reconcile has seen the pending cycle resets; the next reconcile retries",
            { errorTag: error._tag, message: error.message },
          ),
        ),
        Effect.ignore,
        Effect.withSpan("CiMonitor.admitReplayedCiFixes"),
      );

      return {
        rerunWorkflow: Effect.fn("CiMonitor.rerunWorkflow")(function* (request: WorkflowRerun) {
          yield* Effect.annotateCurrentSpan({ ...request });
          const head = yield* checks.rerunWorkflow(request);
          yield* engine.watchCiRerun(request, head);
        }),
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
              const result = yield* reconcileWait(instance, wait).pipe(Effect.result);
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
              ].map(([key, repository]): RepositoryOutcome<RepositoryPollFailure> => ({
                _tag: polled.has(key) ? "Polled" : "RateLimited",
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
          Effect.provideService(EffectRegistry, registry),
          Effect.provideService(CodeHost, codeHost),
        ),
      };
    }),
  );
}
