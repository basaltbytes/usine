import { type Brand, Cause, Duration, Effect, Exit, Fiber, Option, Schema } from "effect";
import { ExecutorOperationError, type ExecutorError } from "./executor.ts";

/** How long a check has to answer. */
const CHECK_LIMIT = Duration.seconds(60);

/** The cause of a check's failure when the check ran out of time. */
class CheckUnanswered extends Schema.TaggedError<
  CheckUnanswered,
  Brand.Brand<"@usine/executor/check-limit/CheckUnanswered">
>("@usine/executor/CheckUnanswered")("CheckUnanswered", {}) {}

/** Whether `error` is the failure of a check that `withinCheckLimit` ended. */
export const isUnansweredCheck = (error: ExecutorError): boolean =>
  error._tag === "ExecutorOperationError" && Schema.is(CheckUnanswered)(error.cause);

/**
 * Runs `check` for at most 60 seconds, then interrupts it and fails with an error that
 * `isUnansweredCheck` accepts. Doesn't wait until the interrupted check has released what it
 * acquired, because a release on a Worker that hangs can take minutes.
 */
export const withinCheckLimit = <A, R>(
  check: Effect.Effect<A, ExecutorError, R>,
): Effect.Effect<A, ExecutorError, R> =>
  Effect.acquireUseRelease(
    Effect.forkDetach(check),
    (running) =>
      Fiber.join(running).pipe(
        Effect.timeoutOption(CHECK_LIMIT),
        Effect.flatMap(
          Option.match({
            onNone: () =>
              running.pipe(
                Fiber.interrupt,
                Effect.forkDetach,
                Effect.andThen(
                  ExecutorOperationError.make({
                    operation: "preflight",
                    message: `The check didn't answer within ${Duration.toSeconds(CHECK_LIMIT)} seconds.`,
                    cause: CheckUnanswered.make({}),
                  }),
                ),
              ),
            onSome: Effect.succeed,
          }),
        ),
      ),
    // Only a caller that stops waiting leaves the check running here.
    (running, exit) =>
      Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)
        ? Fiber.interrupt(running)
        : Effect.void,
  );
