import { type WorkflowRerun, WorkflowRunFacts } from "@usine/core/ci";
import type { CommitSha } from "@usine/core/repository";
import {
  ActionsJobRef,
  CheckFailureEvidence,
  CheckSnapshot,
  FailedCheck,
  GitHubChecks,
  HeadWorkflowRunState,
  PendingCheck,
  PendingCheckReport,
  UnfinishedCheck,
  WorkflowJob,
} from "@usine/github/checks";
import type { GitHubApiError, GitHubRateLimitError } from "@usine/github/github-app";
import { DateTime, Deferred, Effect, Layer, Option, Ref } from "effect";

// The CI run on #1193 whose gate job failed because the jobs it needs stayed queued.
export const gateRunId = 43098104121;
export const gateJob = ActionsJobRef.make({ runId: gateRunId, jobId: 9001 });
export const failedCheck = (name: string, actionsJob?: ActionsJobRef) =>
  FailedCheck.make({ name, actionsJob: Option.fromNullishOr(actionsJob) });

export const job = (id: number, name: string, status: string, conclusion?: string) =>
  WorkflowJob.make({ id, name, status, conclusion: Option.fromUndefinedOr(conclusion) });

// The jobs of CI run 43098104121 on 2026-11-11: the gate job failed because the jobs it needs
// stayed queued after GitHub Actions stalled.
export const gateJobs = [
  job(gateJob.jobId, "ci", "completed", "failure"),
  job(9002, "static", "queued"),
  job(9003, "test (rest)", "queued"),
  job(9004, "test (web)", "completed", "success"),
];

export const makeChecks = Effect.fn("test.makeChecks")(function* (head: CommitSha) {
  const observed = yield* Ref.make(
    CheckSnapshot.make({ pullRequestState: "open", head, state: "pending" }),
  );
  const observationFailure = yield* Ref.make(Option.none<GitHubApiError | GitHubRateLimitError>());
  const pendingStarted = yield* Deferred.make<void>();
  const pendingStalled = yield* Ref.make(false);
  const pendingHistoryDeadline = yield* Ref.make(Option.none<DateTime.Utc>());
  const workflowRuns = yield* Ref.make<
    Effect.Effect<HeadWorkflowRunState, GitHubApiError | GitHubRateLimitError>
  >(Effect.succeed(HeadWorkflowRunState.make({ failed: [], running: [] })));
  const unfinishedChecks = yield* Ref.make<ReadonlyArray<UnfinishedCheck>>([]);
  const failedChecks = yield* Ref.make<ReadonlyArray<FailedCheck>>([failedCheck("ci", gateJob)]);
  const failedStatuses = yield* Ref.make<ReadonlyArray<string>>([]);
  // Runs while `failures` reads the failed checks, such as a rerun that concludes meanwhile.
  const duringFailures = yield* Ref.make<Effect.Effect<void>>(Effect.void);
  // Runs just after `failures` returns, such as a check that fails then.
  const afterFailures = yield* Ref.make<Effect.Effect<void>>(Effect.void);
  // Fails the `failedStatuses` read. GitHub refuses it without the `statuses` permission; the
  // adapter's `unfinishedChecks` then reports the check runs alone, so it reads `unfinishedChecks`.
  const statusReadFailure = yield* Ref.make(Option.none<GitHubApiError | GitHubRateLimitError>());
  // Fails the whole `unfinishedChecks` read.
  const unfinishedReadFailure = yield* Ref.make(
    Option.none<GitHubApiError | GitHubRateLimitError>(),
  );
  const readOr = <A, E>(failure: Ref.Ref<Option.Option<E>>, read: Effect.Effect<A>) =>
    Ref.get(failure).pipe(
      Effect.flatMap(Option.match({ onNone: () => read, onSome: Effect.fail })),
    );
  const rerunFacts = yield* Ref.make<Pick<WorkflowRunFacts, "scope" | "attempt">>({
    scope: "pull_request",
    attempt: 1,
  });
  const submittedReruns = yield* Ref.make<ReadonlyArray<WorkflowRerun>>([]);
  const checks = Layer.succeed(GitHubChecks)({
    prepareRerun: (request) =>
      Effect.map(Ref.get(rerunFacts), (facts) => ({
        run: WorkflowRunFacts.make({
          repository: request.repository,
          workflowRunId: request.workflowRunId,
          head,
          completed: true,
          ...facts,
        }),
        submit: Ref.update(submittedReruns, (requests) => [...requests, request]),
      })),
    workflowRuns: () => workflowRuns.pipe(Ref.get, Effect.flatten),
    unfinishedChecks: () => readOr(unfinishedReadFailure, Ref.get(unfinishedChecks)),
    pendingDetails: (_repository, _head, historyDeadline) =>
      Effect.gen(function* () {
        yield* Ref.set(pendingHistoryDeadline, Option.some(historyDeadline));
        yield* Deferred.succeed(pendingStarted, undefined);
        if (yield* Ref.get(pendingStalled)) return yield* Effect.never;
        return PendingCheckReport.make({
          checks: [
            PendingCheck.make({
              name: "test (web)",
              status: "in_progress",
              startedAt: Option.some(DateTime.makeUnsafe("2026-11-05T19:54:00Z")),
              elapsedMilliseconds: Option.some(31 * 60000),
              previousDurationMilliseconds: Option.some(6 * 60000),
            }),
            PendingCheck.make({
              name: "test (lint)",
              status: "in_progress",
              startedAt: Option.none(),
              elapsedMilliseconds: Option.none(),
              previousDurationMilliseconds: Option.none(),
            }),
            PendingCheck.make({
              name: "test (server)",
              status: "queued",
              startedAt: Option.none(),
              elapsedMilliseconds: Option.none(),
              previousDurationMilliseconds: Option.none(),
            }),
          ],
          omitted: 2,
        });
      }),
    snapshot: () =>
      Effect.gen(function* () {
        const failure = yield* Ref.get(observationFailure);
        if (Option.isSome(failure)) return yield* failure.value;
        return yield* Ref.get(observed);
      }),
    failures: () =>
      duringFailures.pipe(
        Ref.get,
        Effect.flatten,
        Effect.andThen(Ref.get(observed)),
        Effect.flatMap(({ state }) =>
          state === "conflict"
            ? Effect.die("A merge conflict has no failed check logs")
            : Ref.get(failedChecks).pipe(
                Effect.map((checks) =>
                  CheckFailureEvidence.make({
                    checks,
                    excerpt: checks.length === 0 ? "" : "TypeError: failing CI log",
                  }),
                ),
              ),
        ),
        Effect.tap(() => afterFailures.pipe(Ref.get, Effect.flatten)),
      ),
    failedStatuses: () =>
      readOr(statusReadFailure, Ref.get(failedStatuses)).pipe(
        Effect.map((contexts) =>
          CheckFailureEvidence.make({
            checks: contexts.map((context) => failedCheck(context)),
            excerpt: contexts.map((context) => `${context}\nBuild failed`).join("\n\n"),
          }),
        ),
      ),
  });
  return {
    checks,
    rerunFacts,
    submittedReruns,
    observed,
    observationFailure,
    pendingStarted,
    pendingStalled,
    pendingHistoryDeadline,
    workflowRuns,
    unfinishedChecks,
    failedChecks,
    failedStatuses,
    duringFailures,
    afterFailures,
    statusReadFailure,
    unfinishedReadFailure,
  };
});
