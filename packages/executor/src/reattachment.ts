import type { AttemptId } from "@usine/core/attempt";
import type { WorkerName } from "@usine/core/worker";
import { type Brand, Effect, Exit, Schedule, Schema, Scope } from "effect";
import type { ExecutorError } from "./executor.ts";

/** The cause of a reattachment's failure when the Attempt's checkout no longer exists. */
export class CheckoutGone extends Schema.TaggedError<
  CheckoutGone,
  Brand.Brand<"@usine/executor/reattachment/CheckoutGone">
>("@usine/executor/CheckoutGone")("CheckoutGone", {
  /** What is missing, such as the checkout's path or the machine that had it. */
  missing: Schema.String,
}) {}

/** Whether a reattachment that failed with `error` would fail again: its checkout is gone, or its access is refused. */
const isFinal = (error: ExecutorError): boolean => {
  switch (error._tag) {
    case "CredentialUnavailableError":
      return error.reason === "refused";
    case "WorkerCapabilityError":
      return error.capability === "credentials" || error.capability === "provider";
    case "ExecutorOperationError":
      return Schema.is(CheckoutGone)(error.cause);
  }
};

/** How long a reattachment is retried. */
const REATTACH_LIMIT = "15 minutes";

/**
 * Retries `reattach`, one step of reattaching the Attempt, while `retries` accepts its failure: after 1
 * second, then after twice the last delay, up to 30 seconds, until `REATTACH_LIMIT` passes. Then
 * fails with the last failure.
 */
export const retryReattachment =
  <E extends Error & { readonly _tag: string }>(
    attempt: { readonly attemptId: AttemptId; readonly worker: WorkerName },
    retries: (error: E) => boolean,
  ) =>
  <A, R>(reattach: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    reattach.pipe(
      Effect.retry(($) =>
        $(Schedule.min([Schedule.exponential("1 second"), Schedule.spaced("30 seconds")])).pipe(
          Schedule.while(({ input }) => retries(input)),
          Schedule.upTo({ duration: REATTACH_LIMIT }),
          Schedule.tap(({ input, attempt: retry, duration }) =>
            Effect.logWarning("Could not reattach the Attempt; trying again", {
              ...attempt,
              retry,
              delay: duration,
              errorTag: input._tag,
              message: input.message,
            }),
          ),
        ),
      ),
      Effect.tapError((error) =>
        Effect.logError(
          retries(error)
            ? `The Attempt could not be reattached within ${REATTACH_LIMIT}`
            : "The Attempt cannot be reattached; not trying again",
          { ...attempt, errorTag: error._tag, message: error.message },
        ),
      ),
    );

/**
 * Retries `acquire` as `retryReattachment` does. Each try acquires in its own scope within the
 * caller's, which closes if the try fails.
 */
export const reattaching =
  (attempt: { readonly attemptId: AttemptId; readonly worker: WorkerName }) =>
  <A, R>(
    acquire: Effect.Effect<A, ExecutorError, R | Scope.Scope>,
  ): Effect.Effect<A, ExecutorError, R | Scope.Scope> =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const parent = yield* Effect.scope;
        const scope = yield* Scope.fork(parent);
        return yield* restore(acquire).pipe(
          Scope.provide(scope),
          Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
        );
      }),
    ).pipe(retryReattachment(attempt, (error: ExecutorError) => !isFinal(error)));
