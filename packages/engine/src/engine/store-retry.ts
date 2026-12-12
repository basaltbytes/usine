import type { RunId } from "@usine/core/run";
import { Effect, Schedule } from "effect";
import type { RunStoreError } from "./error.ts";

/** The number of retries for a store operation that failed to persist. */
const STORE_RETRIES = 4;

/** The delay before the first retry; each later delay doubles. */
const STORE_RETRY_DELAY = "100 millis";

/**
 * Retries a store operation that fails with `EnginePersistenceError`, with exponential backoff.
 * Returns other errors and the last persistence error.
 */
export const retryingStore =
  (runId: RunId, operation: string) =>
  <A, E extends RunStoreError>(effect: Effect.Effect<A, E>): Effect.Effect<A, E> =>
    effect.pipe(
      Effect.tapError((error) =>
        error._tag === "EnginePersistenceError"
          ? Effect.logWarning("A Run store operation failed to persist", {
              runId,
              operation,
              cause: error.cause,
            })
          : Effect.void,
      ),
      Effect.retry({
        schedule: Schedule.exponential(STORE_RETRY_DELAY),
        times: STORE_RETRIES,
        while: (error) => error._tag === "EnginePersistenceError",
      }),
    );
