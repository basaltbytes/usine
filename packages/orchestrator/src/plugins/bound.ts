import { Cause, type Duration, Effect, Fiber, Option, Predicate } from "effect";

/** Interrupts `fiber` without waiting for it to stop. */
const interruptDetached = <A, E>(fiber: Fiber.Fiber<A, E>) =>
  Fiber.interrupt(fiber).pipe(Effect.forkDetach, Effect.asVoid);

/**
 * Runs `effect`, a call into plugin code, in its own fiber and returns its answer, or `None`
 * after `bound`. On a timeout, or when the caller is interrupted, it interrupts that fiber without
 * waiting for it, so plugin code that runs uninterruptibly doesn't hold the caller past `bound`.
 */
export const answerWithin = <A, E>(
  effect: Effect.Effect<A, E>,
  bound: Duration.Input,
): Effect.Effect<Option.Option<A>, E> =>
  Effect.uninterruptibleMask((restore) =>
    Effect.flatMap(Effect.forkDetach(effect), (fiber) =>
      restore(Fiber.join(fiber).pipe(Effect.timeoutOption(bound))).pipe(
        Effect.tap((answer) => (Option.isNone(answer) ? interruptDetached(fiber) : Effect.void)),
        Effect.onInterrupt(() => interruptDetached(fiber)),
      ),
    ),
  );

/** Returns a sentence for the first failure or defect in `cause`. */
export const reasonOf = (cause: Cause.Cause<unknown>): string => {
  if (Cause.hasInterruptsOnly(cause)) return "it was interrupted";
  const squashed = Cause.squash(cause);
  return Predicate.hasProperty(squashed, "message") && Predicate.isString(squashed.message)
    ? squashed.message
    : String(squashed);
};

/**
 * Whether `cause` died because plugin code read the service whose key is `key`, which the context
 * that the server gave it doesn't hold.
 */
export const missingService = (cause: Cause.Cause<unknown>, key: string): boolean =>
  cause.reasons.some(
    (reason) =>
      Cause.isDieReason(reason) &&
      Predicate.hasProperty(reason.defect, "message") &&
      reason.defect.message === `Service not found: ${key}`,
  );
