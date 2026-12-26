import type { AttemptId } from "@usine/core/attempt";
import type { WorkerName } from "@usine/core/worker";
import {
  type Brand,
  DateTime,
  Duration,
  Effect,
  Exit,
  Fiber,
  Option,
  Ref,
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

/**
 * The cause of a `WorkerCapabilityError` when a Worker or its provider refuses the token or key,
 * or usine refuses the access that the Attempt needs. A capability error with another cause can
 * pass, for example once an operator corrects the Worker's configuration.
 */
export class AccessRefused extends Schema.TaggedError<
  AccessRefused,
  Brand.Brand<"@usine/executor/reattachment/AccessRefused">
>("@usine/executor/AccessRefused")("AccessRefused", {
  /** The refusal. Contains no token. */
  message: Schema.NonEmptyString,
}) {}

/** The error when a reattachment's limit passes and none of the current step's tries has failed. */
export class ReattachmentLimitPassed extends Schema.TaggedError<
  ReattachmentLimitPassed,
  Brand.Brand<"@usine/executor/reattachment/ReattachmentLimitPassed">
>("@usine/executor/ReattachmentLimitPassed")("ReattachmentLimitPassed", {
  message: Schema.NonEmptyString,
}) {}

/** A failure of `reattaching`. */
export type ReattachmentError = ExecutorError | ReattachmentLimitPassed;

/** Whether a reattachment that failed with `error` would fail again: its checkout is gone, or its access is refused. */
const isFinal = (error: ExecutorError): boolean => {
  switch (error._tag) {
    case "CredentialUnavailableError":
      return error.reason === "refused";
    case "WorkerCapabilityError":
      return Schema.is(AccessRefused)(error.cause);
    case "ExecutorOperationError":
      return Schema.is(CheckoutGone)(error.cause);
  }
};

/** The operator's limit on a reattachment, which all its steps share. */
export interface ReattachmentLimit {
  /** The Attempt's `settings.max_reattach_minutes`. */
  readonly minutes: number;
  /** When the reattachment fails, also while a try runs or waits. */
  readonly deadline: DateTime.Utc;
}

/** How long a reattachment is tried again, and who learns of its failures. */
export interface ReattachmentRetry {
  /** `None` tries again until the reattachment succeeds or is interrupted. */
  readonly limit: Option.Option<ReattachmentLimit>;
  /** Runs after each failed try that isn't final, before the wait for the next try or the limit. */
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
 * Runs `step` until the deadline of `limit`, then interrupts it, waits until it has released what
 * it acquired, and returns `None`. Doesn't start `step` once the deadline has passed.
 */
const beforeDeadline =
  ({ deadline }: ReattachmentLimit) =>
  <A, E, R>(step: Effect.Effect<A, E, R>): Effect.Effect<Option.Option<A>, E, R> =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const remaining = DateTime.distance(now, deadline);
      if (!Duration.isGreaterThan(remaining, Duration.zero)) return Option.none();
      return yield* Effect.acquireUseRelease(
        Effect.forkChild(step),
        (running) => Fiber.join(running).pipe(Effect.timeoutOption(remaining)),
        Fiber.interrupt,
      );
    });

/**
 * Retries `step`, one step of a reattachment, while `retries` accepts its failure: after 1 second,
 * then after twice the last delay, up to 30 seconds. With a limit, ends `step` at the deadline,
 * whether it runs or waits, and fails with its last failure, or with `ReattachmentLimitPassed` if
 * it has none.
 */
export const retryReattachment =
  <E extends Error & { readonly _tag: string }>(
    { attemptId, worker, limit, onRetry }: Reattachment,
    retries: (error: E) => boolean,
  ) =>
  <A, R>(step: Effect.Effect<A, E, R>): Effect.Effect<A, E | ReattachmentLimitPassed, R> =>
    Effect.gen(function* () {
      const lastFailure = yield* Ref.make(Option.none<E>());
      const fieldsOf = (error: Error & { readonly _tag: string }) => ({
        attemptId,
        worker,
        errorTag: error._tag,
        message: error.message,
      });
      const tries = step.pipe(
        Effect.retry(($) =>
          $(Schedule.min([Schedule.exponential("1 second"), Schedule.spaced("30 seconds")])).pipe(
            Schedule.while(({ input }) => retries(input)),
            Schedule.tap(({ input, attempt: retry, duration }) =>
              Effect.logWarning("Could not reattach the Attempt; trying again", {
                ...fieldsOf(input),
                retry,
                delay: duration,
              }).pipe(
                Effect.andThen(Ref.set(lastFailure, Option.some(input))),
                Effect.andThen(onRetry(input)),
              ),
            ),
          ),
        ),
        Effect.tapError((error) =>
          Effect.logError("The Attempt cannot be reattached; not trying again", fieldsOf(error)),
        ),
      );
      if (Option.isNone(limit)) return yield* tries;
      const { minutes } = limit.value;
      const done = yield* tries.pipe(beforeDeadline(limit.value));
      if (Option.isSome(done)) return done.value;
      const failure = yield* Ref.get(lastFailure);
      const error = Option.getOrElse(failure, () =>
        ReattachmentLimitPassed.make({
          message: `The limit settings.max_reattach_minutes (${minutes}) passed before the attempt was reattached`,
        }),
      );
      yield* Effect.logError(
        "The limit settings.max_reattach_minutes ended the Attempt's reattachment",
        { ...fieldsOf(error), maxReattachMinutes: minutes },
      );
      return yield* Effect.fail(error);
    });

/**
 * Retries `acquire` as `retryReattachment` does. Each try acquires in its own scope within the
 * caller's, which closes if the try fails or the limit interrupts it.
 */
export const reattaching =
  (reattachment: Reattachment) =>
  <A, R>(
    acquire: Effect.Effect<A, ExecutorError, R | Scope.Scope>,
  ): Effect.Effect<A, ReattachmentError, R | Scope.Scope> =>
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
