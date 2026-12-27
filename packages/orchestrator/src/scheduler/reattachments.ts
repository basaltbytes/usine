import type { ItemKey } from "@usine/core/item";
import type { LoopName } from "@usine/core/loop";
import type { RunId } from "@usine/core/run";
import type { StepExecution } from "@usine/engine/step-executor";
import {
  type Executor,
  type ExecutorError,
  reattaching,
  type Reattachment,
  type ReattachmentError,
} from "@usine/executor";
import { DateTime, Effect, Option, Ref, type Scope } from "effect";
import type { WorkerName } from "@usine/core/worker";
import type { ReconnectingRun, WorkerPreflightFailure } from "../worker-status.ts";

/** What the change notice of a Run needs. */
interface ChangedRun {
  readonly runId: RunId;
  readonly loop: LoopName;
  readonly itemKey: ItemKey;
}

type Execution = Pick<StepExecution, "run" | "attempt" | "itemKey">;

const fieldsOf = ({ run, attempt }: Execution) => ({
  runId: run.id,
  attemptId: attempt.id,
  worker: attempt.worker,
});

/** Runs `step` of an Attempt within the limit of its `reattachment`, if it is one. */
export const withinLimitOf =
  (reattachment: Option.Option<Reattachment>) =>
  <A, R>(step: Effect.Effect<A, ExecutorError, R>) =>
    Option.match(reattachment, {
      onNone: (): Effect.Effect<A, ReattachmentError, R | Scope.Scope> => step,
      onSome: (retried) => step.pipe(reattaching(retried)),
    });

/** What the preflight knows of each Worker's startup check. */
interface WorkerChecks {
  readonly hasAnswered: (worker: WorkerName) => Effect.Effect<boolean>;
  readonly ended: (worker: WorkerName) => Effect.Effect<boolean>;
  readonly answered: (worker: WorkerName) => Effect.Effect<void>;
  readonly unavailable: Effect.Effect<ReadonlyArray<WorkerPreflightFailure>>;
}

/**
 * Starts reattachments, and holds the last error of each one that is tried again, for the views of
 * its Run. `checks` are the startup checks of the Workers. `changed` publishes that the views
 * of a Run changed.
 */
export const reattachmentsFor = Effect.fn("WorkerScheduler.reattachmentsFor")(function* (
  executor: Pick<Executor["Service"], "maxReattachMinutes">,
  checks: WorkerChecks,
  changed: (run: ChangedRun) => Effect.Effect<void>,
) {
  const reconnecting = yield* Ref.make<ReadonlyMap<RunId, ReconnectingRun>>(new Map());

  const publish = ({ run, itemKey }: Execution) =>
    changed({ runId: run.id, loop: run.loop, itemKey });

  /** Records that a try of `execution` failed with `error` and that another one follows. */
  const failed = Effect.fn("WorkerScheduler.reattachmentFailed")(function* (
    execution: Execution,
    error: Error,
  ) {
    const { runId, attemptId, worker } = fieldsOf(execution);
    yield* Effect.annotateCurrentSpan({ runId, attemptId, worker });
    const before = yield* Ref.modify(reconnecting, (current) => [
      current.get(runId)?.error,
      new Map(current).set(runId, { runId, worker, error: error.message }),
    ]);
    if (before !== error.message) yield* publish(execution);
  });

  /** Records that the reattachment of `execution` succeeded, failed, or was interrupted. */
  const ended = Effect.fn("WorkerScheduler.reattachmentEnded")(function* (execution: Execution) {
    const fields = fieldsOf(execution);
    yield* Effect.annotateCurrentSpan(fields);
    const removed = yield* Ref.modify(reconnecting, (current) => {
      const next = new Map(current);
      return [next.delete(fields.runId), next];
    });
    if (!removed) return;
    yield* Effect.logInfo("The Attempt no longer reconnects", fields);
    yield* publish(execution);
  });

  /**
   * Waits until the startup check of the Attempt's Worker ends, and, if the Worker didn't answer
   * it, until it answers a later check. Shows the wait for that answer on the Run. A command to a
   * Worker that hangs takes minutes to fail, so waiting is faster than trying.
   */
  const untilAnswered = Effect.fn("WorkerScheduler.reattachmentUntilAnswered")(function* (
    execution: Execution,
  ) {
    const fields = fieldsOf(execution);
    const { worker } = fields;
    yield* Effect.annotateCurrentSpan(fields);
    if (yield* checks.ended(worker)) return;
    const reason = (yield* checks.unavailable).find((failure) => failure.worker === worker);
    yield* Effect.logWarning(
      "The Attempt reconnects once its Worker answers a check; the Worker didn't answer the last one",
      { ...fields, message: reason?.message },
    );
    if (reason !== undefined) yield* failed(execution, new Error(reason.message));
    yield* checks.answered(worker);
    yield* Effect.logInfo("The Attempt's Worker answers again; reattaching", fields);
  });

  /**
   * Returns how `execution` is reattached: within the limit that the Attempt started with, counted
   * from now, with each failure that is tried again shown on its Run until the scope closes. The
   * read of that limit has no limit of its own; if it outlasts the limit, the next step fails
   * without starting. Returns once the Attempt's Worker has answered a check.
   */
  const begin = Effect.fn("WorkerScheduler.beginReattachment")(function* (execution: Execution) {
    const fields = fieldsOf(execution);
    const { attemptId, worker } = fields;
    yield* Effect.annotateCurrentSpan(fields);
    yield* Effect.addFinalizer(() => ended(execution));
    const startedAt = yield* DateTime.now;
    const unlimited: Reattachment = {
      attemptId,
      worker,
      limit: Option.none(),
      onRetry: (error) => failed(execution, error),
    };
    const maxMinutes = yield* executor.maxReattachMinutes(attemptId).pipe(reattaching(unlimited));
    yield* Effect.logInfo("Reattaching the Attempt after a restart", {
      ...fields,
      maxReattachMinutes: Option.getOrElse(maxMinutes, () => "none"),
    });
    const limit = Option.map(maxMinutes, (minutes) => ({
      minutes,
      deadline: DateTime.add(startedAt, { minutes }),
    }));
    const reattachment: Reattachment = { ...unlimited, limit };
    if (!(yield* checks.hasAnswered(worker)))
      yield* untilAnswered(execution).pipe(reattaching(reattachment));
    return reattachment;
  });

  return {
    current: Effect.map(Ref.get(reconnecting), (runs) => [...runs.values()]),
    begin,
    ended,
  } as const;
});
