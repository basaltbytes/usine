import type { WorkerName } from "@usine/core/worker";
import { Effect, TxRef } from "effect";

/** Why the result of a superseded preflight is ignored, for the logs. */
export const SUPERSEDED_REASON =
  "A worker check failed while an attempt prepared, after this preflight started";

/**
 * Tracks which preflights are superseded: a check failed while an Attempt prepared on the Worker
 * after the preflight started, and the Worker is still in `blocked`. The result of such a preflight
 * can predate the failure.
 */
export const supersededPreflightsFor = Effect.fnUntraced(function* (
  blocked: TxRef.TxRef<ReadonlyMap<WorkerName, string>>,
) {
  const failures = yield* TxRef.make<ReadonlyMap<WorkerName, number>>(new Map());

  /** Returns how many checks of `worker` failed while an Attempt prepared. */
  const failureCount = (worker: WorkerName) =>
    Effect.map(TxRef.get(failures), (current) => current.get(worker) ?? 0);

  /** Counts a failed check of `worker`, blocks the Worker with `message`, and returns the count. */
  const attemptFailed = (worker: WorkerName, message: string) =>
    Effect.tx(
      Effect.gen(function* () {
        const count = (yield* failureCount(worker)) + 1;
        yield* TxRef.update(failures, (current) => new Map(current).set(worker, count));
        yield* TxRef.update(blocked, (current) => new Map(current).set(worker, message));
        return count;
      }),
    );

  /** Returns whether a preflight of `worker` that started at `failuresBefore` is superseded. */
  const isSuperseded = (worker: WorkerName, failuresBefore: number) =>
    Effect.tx(
      Effect.gen(function* () {
        const count = yield* failureCount(worker);
        return count !== failuresBefore && (yield* TxRef.get(blocked)).has(worker);
      }),
    );

  return { failureCount, attemptFailed, isSuperseded };
});
