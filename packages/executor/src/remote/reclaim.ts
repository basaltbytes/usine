import { Duration, Effect, Exit, Semaphore } from "effect";

/**
 * Shares cleanup by physical location, including across connection changes to the same host.
 * Callers wait for a cleanup in progress and get its result. A success is final; after a failure,
 * the next call runs the cleanup again.
 */
export const reclaimOnceFor = <A, E>(
  keyOf: (value: A) => string,
  reclaim: (value: A) => Effect.Effect<void, E>,
) =>
  Effect.gen(function* () {
    const reclamations = new Map<string, Effect.Effect<void, E>>();
    const exclusive = yield* Semaphore.make(1);
    return (value: A) =>
      exclusive
        .withPermit(
          Effect.gen(function* () {
            const key = keyOf(value);
            const existing = reclamations.get(key);
            if (existing !== undefined) {
              // The caller runs the cached reclamation effect.
              // @effect-diagnostics-next-line returnEffectInGen:off
              return existing;
            }
            const run = yield* Effect.cachedWithTTL(reclaim(value), (exit) =>
              Exit.isSuccess(exit) ? Duration.infinity : Duration.zero,
            );
            reclamations.set(key, run);
            // The caller runs the cached reclamation effect.
            // @effect-diagnostics-next-line returnEffectInGen:off
            return run;
          }),
        )
        .pipe(Effect.flatten);
  });
