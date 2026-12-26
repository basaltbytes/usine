import type { AttemptId } from "@usine/core/attempt";
import type { WorkerName } from "@usine/core/worker";
import {
  type Brand,
  DateTime,
  Duration,
  Effect,
  Exit,
  Option,
  Schedule,
  Schema,
  Scope,
} from "effect";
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

/** The operator's limit on a reattachment, which all its steps share. */
export interface ReattachmentLimit {
  /** The Attempt's `settings.max_reattach_minutes`. */
  readonly minutes: number;
  /** No try starts after this time. */
  readonly deadline: DateTime.Utc;
}

/** How long a reattachment is tried again, and who learns of its failures. */
export interface ReattachmentRetry {
  /** `None` tries again until the reattachment succeeds or is interrupted. */
  readonly limit: Option.Option<ReattachmentLimit>;
  /** Runs after each failed try that another one follows, before the wait. */
  readonly onRetry: (error: Error) => Effect.Effect<void>;
}

/** A retry without a limit that tells nobody. */
export const unlimitedRetry: ReattachmentRetry = {
  limit: Option.none(),
  onRetry: () => Effect.void,
};

/** What `retryReattachment` needs of the Attempt. It logs only the ID, the worker, and the limit. */
export interface Reattachment extends ReattachmentRetry {
  readonly attemptId: AttemptId;
  readonly worker: WorkerName;
}

/**
 * Retries `step`, one step of a reattachment, while `retries` accepts its failure: after 1 second,
 * then after twice the last delay, up to 30 seconds. With a limit, fails with the last failure once
 * the next try would start after its deadline.
 */
export const retryReattachment =
  <E extends Error & { readonly _tag: string }>(
    { attemptId, worker, limit, onRetry }: Reattachment,
    retries: (error: E) => boolean,
  ) =>
  <A, R>(step: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    step.pipe(
      Effect.retry(($) =>
        $(Schedule.min([Schedule.exponential("1 second"), Schedule.spaced("30 seconds")])).pipe(
          Schedule.while(
            ({ input, now, duration }) =>
              retries(input) &&
              Option.match(limit, {
                onNone: () => true,
                onSome: ({ deadline }) =>
                  now + Duration.toMillis(duration) <= DateTime.toEpochMillis(deadline),
              }),
          ),
          Schedule.tap(({ input, attempt: retry, duration }) =>
            Effect.logWarning("Could not reattach the Attempt; trying again", {
              attemptId,
              worker,
              retry,
              delay: duration,
              errorTag: input._tag,
              message: input.message,
            }).pipe(Effect.andThen(onRetry(input))),
          ),
        ),
      ),
      Effect.tapError((error) => {
        const fields = { attemptId, worker, errorTag: error._tag, message: error.message };
        return retries(error) && Option.isSome(limit)
          ? Effect.logError(
              "The limit settings.max_reattach_minutes ended the Attempt's reattachment",
              { ...fields, maxReattachMinutes: limit.value.minutes },
            )
          : Effect.logError("The Attempt cannot be reattached; not trying again", fields);
      }),
    );

/**
 * Retries `acquire` as `retryReattachment` does. Each try acquires in its own scope within the
 * caller's, which closes if the try fails.
 */
export const reattaching =
  (reattachment: Reattachment) =>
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
    ).pipe(retryReattachment(reattachment, (error: ExecutorError) => !isFinal(error)));
