import type { WorkerName } from "@usine/core/worker";
import { Effect, Option, TxRef } from "effect";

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

  /** Supersedes the preflights of `worker` that run now. The caller's transaction blocks it. */
  const supersede = (worker: WorkerName) =>
    TxRef.update(failures, (current) =>
      new Map(current).set(worker, (current.get(worker) ?? 0) + 1),
    );

  /**
   * Runs `apply`, which applies the result of a preflight of `worker` that started at
   * `failuresBefore`, or returns `None` if the preflight is superseded. The comparison and `apply`
   * are one transaction, so no failure of an Attempt comes between them.
   */
  const unlessSuperseded = <A>(
    worker: WorkerName,
    failuresBefore: number,
    apply: Effect.Effect<A>,
  ): Effect.Effect<Option.Option<A>> =>
    Effect.tx(
      Effect.gen(function* () {
        const failed = (yield* failureCount(worker)) !== failuresBefore;
        if (failed && (yield* TxRef.get(blocked)).has(worker)) return Option.none<A>();
        return yield* Effect.asSome(apply);
      }),
    );

  return { failureCount, supersede, unlessSuperseded };
});
