import { Clock, Duration, Effect, Exit, Result, Schema } from "effect";
import {
  describeUnverifiedHandoff,
  GitReadFailed,
  type UnverifiedHandoff,
  VerificationTimedOut,
} from "../ci.ts";
import { retryTransient } from "../retry.ts";
import { withMergedBase } from "./base-merge.ts";
import type { HarvestCommand, ReadError } from "./github-read.ts";
import type { HarvestSpec } from "./harvest.ts";
import type { PullRequest } from "./result.ts";

/** The fields that name the Attempt in the verification's logs. */
type VerificationSpec = Pick<HarvestSpec, "attemptId" | "repository">;

/** The time limit for each try of verifying the pull request that CI waits on. */
const VERIFICATION_BUDGET = Duration.seconds(30);

/** The pull requests at the checkout's final commit, or why the one that CI waits on isn't verified. */
export type PullRequestHarvest = Result.Result<ReadonlyArray<PullRequest>, UnverifiedHandoff>;

/**
 * Returns `run` with an info log of how long each command took, also for one that failed or that
 * the verification budget interrupted.
 */
export const timedReads =
  <E>(spec: VerificationSpec, run: HarvestCommand<E>): HarvestCommand<E> =>
  (command, args) =>
    Effect.flatMap(Clock.currentTimeMillis, (startedAt) =>
      run(command, args).pipe(
        Effect.onExit((exit) =>
          Effect.flatMap(Clock.currentTimeMillis, (endedAt) =>
            Effect.logInfo("Ran a read that verifies the pull request that CI waits on", {
              attemptId: spec.attemptId,
              repository: spec.repository,
              command: [command, ...args].join(" "),
              durationMs: endedAt - startedAt,
              outcome: Exit.isSuccess(exit)
                ? "succeeded"
                : Exit.hasInterrupts(exit)
                  ? "interrupted"
                  : "failed",
            }),
          ),
        ),
      ),
    );

/** Accepts the failures that no read has retried yet: `readGitHub` retries GitHub's itself. */
const isUnretriedRead = Schema.is(Schema.Union([GitReadFailed, VerificationTimedOut]));

/**
 * Runs `verification` with the verification budget for each try, and logs the outcome. Repeats it
 * at most twice, on `retryTransient`'s schedule, after a failed `git` read or a timeout. Fails
 * with `VerificationTimedOut` if the last try doesn't finish.
 */
// Stryker disable next-line StringLiteral: The span name only labels traces of the verification.
const verificationOutcome = Effect.fn("StepResult.verificationOutcome")(function* (
  spec: VerificationSpec,
  verification: Effect.Effect<ReadonlyArray<PullRequest>, UnverifiedHandoff>,
): Effect.fn.Return<PullRequestHarvest> {
  // Stryker disable next-line ObjectLiteral: The annotations only label traces of the verification.
  yield* Effect.annotateCurrentSpan({ attemptId: spec.attemptId, repository: spec.repository });
  return yield* verification.pipe(
    Effect.timeoutOrElse({
      duration: VERIFICATION_BUDGET,
      orElse: () =>
        Effect.fail(
          VerificationTimedOut.make({ seconds: Duration.toSeconds(VERIFICATION_BUDGET) }),
        ),
    }),
    retryTransient(isUnretriedRead, ({ error, retry, delay }) =>
      Effect.logWarning("Could not verify the pull request that CI waits on; retrying", {
        attemptId: spec.attemptId,
        repository: spec.repository,
        reason: error._tag,
        detail: describeUnverifiedHandoff(error),
        retry,
        delayMs: Duration.toMillis(delay),
      }),
    ),
    Effect.result,
    Effect.tap(
      Result.match({
        onSuccess: (pullRequests) =>
          Effect.logInfo("Verified the pull request that CI waits on", {
            attemptId: spec.attemptId,
            repository: spec.repository,
            pullRequests: pullRequests.map(({ number }) => number),
          }),
        onFailure: (reason) =>
          Effect.logInfo("Could not verify the pull request that CI waits on", {
            attemptId: spec.attemptId,
            repository: spec.repository,
            reason: reason._tag,
            detail: describeUnverifiedHandoff(reason),
          }),
      }),
    ),
  );
});

/**
 * Runs `verification` as `verificationOutcome` does. Adds the base branch commit that the Run merged
 * to the pull request that started it, if the Run only merged the base branch.
 */
// Stryker disable next-line StringLiteral: The span name only labels traces of the verification.
export const verifyPushed = Effect.fn("StepResult.verifyPushed")(function* <E extends ReadError>(
  spec: HarvestSpec,
  run: HarvestCommand<E>,
  verification: Effect.Effect<ReadonlyArray<PullRequest>, UnverifiedHandoff>,
): Effect.fn.Return<PullRequestHarvest> {
  // Stryker disable next-line ObjectLiteral: The annotations only label traces of the verification.
  yield* Effect.annotateCurrentSpan({ attemptId: spec.attemptId, repository: spec.repository });
  const verified = yield* verificationOutcome(spec, verification);
  if (Result.isFailure(verified)) return verified;
  const pullRequests = yield* withMergedBase(spec, run, verified.success);
  return Result.succeed(pullRequests);
});
