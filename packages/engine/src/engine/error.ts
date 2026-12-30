import { AttemptId } from "@usine/core/attempt";
import { type AttemptFailure, InfraFailure } from "@usine/core/attempt/failure";
import { LoopName, OutcomeName } from "@usine/core/loop";
import { RunId } from "@usine/core/run";
import { WorkerName } from "@usine/core/worker";
import { type Brand, Effect, Schema } from "effect";

/** An error for a Run ID that doesn't exist. */
export class RunNotFoundError extends Schema.TaggedError<
  RunNotFoundError,
  Brand.Brand<"@usine/engine/engine/error/RunNotFoundError">
>("@usine/engine/RunNotFoundError")("RunNotFoundError", {
  /** The requested run ID that has no stored record. */
  runId: RunId,
}) {}

/** An error for an operator action that the Run's state doesn't allow. */
export class RunOperationRejectedError extends Schema.TaggedError<
  RunOperationRejectedError,
  Brand.Brand<"@usine/engine/engine/error/RunOperationRejectedError">
>("@usine/engine/RunOperationRejectedError")("RunOperationRejectedError", {
  /** The run on which the operator requested the action. */
  runId: RunId,
  /** The requested operator action. */
  operation: Schema.Literals([
    "approve",
    "retry",
    "resolveFailure",
    "applyCiLabels",
    "pickOutcome",
    "runAgain",
    "cancel",
  ]),
  /** The stored run state that does not allow the action. */
  state: Schema.String,
}) {}

/** An error for a retry or run again while `openRunId`, a conflicting Run on the Item, is open. */
export class RunRetryBlockedError extends Schema.TaggedError<
  RunRetryBlockedError,
  Brand.Brand<"@usine/engine/engine/error/RunRetryBlockedError">
>("@usine/engine/RunRetryBlockedError")("RunRetryBlockedError", {
  /** The closed run for which a retry or run-again request was rejected. */
  runId: RunId,
  /** The open run on the item that prevents admission. */
  openRunId: RunId,
  /** The loop of the conflicting run. */
  openLoop: LoopName,
  /** An operator-facing explanation; its wording is not a stable error code. */
  message: Schema.NonEmptyString,
}) {}

/** An error reading or writing the instance's durable records. */
export class EnginePersistenceError extends Schema.TaggedError<
  EnginePersistenceError,
  Brand.Brand<"@usine/engine/engine/error/EnginePersistenceError">
>("@usine/engine/EnginePersistenceError")("EnginePersistenceError", {
  /** The read, write, or initialization operation that failed. */
  operation: Schema.String,
  /** The original storage or decoding failure, retained for diagnostics. */
  cause: Schema.Defect(),
}) {}

/** Turns every failure of `effect` into an `EnginePersistenceError` of `operation`. */
export const persistence =
  (operation: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, EnginePersistenceError, R> =>
    Effect.mapError(effect, (cause) => EnginePersistenceError.make({ operation, cause }));

/** An error for a canceled Run whose active Attempt couldn't be interrupted. */
export class AttemptCancellationError extends Schema.TaggedError<
  AttemptCancellationError,
  Brand.Brand<"@usine/engine/engine/error/AttemptCancellationError">
>("@usine/engine/AttemptCancellationError")("AttemptCancellationError", {
  /** The active attempt whose stop could not be confirmed after its run was canceled. */
  attemptId: AttemptId,
  /** The executor failure that prevented confirmation of the parent task stop. */
  cause: Schema.Defect(),
}) {}

/** The errors that the Run store can fail with. */
export const RunStoreError = Schema.Union([
  RunNotFoundError,
  RunOperationRejectedError,
  RunRetryBlockedError,
  EnginePersistenceError,
]);

export type RunStoreError = typeof RunStoreError.Type;

/** An error for an Attempt that is no longer live or whose channel rejected operator input. */
export class RunInterventionRejectedError extends Schema.TaggedError<
  RunInterventionRejectedError,
  Brand.Brand<"@usine/engine/engine/error/RunInterventionRejectedError">
>("@usine/engine/RunInterventionRejectedError")("RunInterventionRejectedError", {
  /** The run targeted by the operator input. */
  runId: RunId,
  /** The attempt that is inactive or rejected the input. */
  attemptId: AttemptId,
  /** The reason input could not be delivered, for display to the operator. */
  message: Schema.NonEmptyString,
}) {}

/**
 * An error for discarding the leftovers of a Worker that is still in `usine.yaml` or still has
 * open Attempts. Nothing is discarded.
 */
export class LeftoversDiscardRejectedError extends Schema.TaggedError<
  LeftoversDiscardRejectedError,
  Brand.Brand<"@usine/engine/engine/error/LeftoversDiscardRejectedError">
>("@usine/engine/LeftoversDiscardRejectedError")("LeftoversDiscardRejectedError", {
  /** The configured worker or worker with open attempts whose leftovers cannot be discarded. */
  worker: WorkerName,
  /** The number of open Attempts on `worker`. */
  running: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
}) {}

/** Run store failures plus failures to confirm cancellation or deliver operator input. */
/** GitHub refused the labels of the outcome that the operator picked; earlier requests may have applied. */
export class OutcomeLabelsRefusedError extends Schema.TaggedError<
  OutcomeLabelsRefusedError,
  Brand.Brand<"@usine/engine/engine/error/OutcomeLabelsRefusedError">
>("@usine/engine/OutcomeLabelsRefusedError")("OutcomeLabelsRefusedError", {
  runId: RunId,
  /** The picked outcome. */
  outcome: OutcomeName,
  /** The operator-facing reason, such as GitHub's response. */
  message: Schema.NonEmptyString,
}) {}

export const RunEngineError = Schema.Union([
  RunNotFoundError,
  OutcomeLabelsRefusedError,
  RunOperationRejectedError,
  RunRetryBlockedError,
  EnginePersistenceError,
  AttemptCancellationError,
  RunInterventionRejectedError,
]);

export type RunEngineError = typeof RunEngineError.Type;

/**
 * Makes a store operation fail as the sinks of an executor do: a persistence error becomes an
 * `InfraFailure`, and other store errors are defects.
 */
export const asAttemptFailure = <A, R>(
  effect: Effect.Effect<A, RunStoreError, R>,
): Effect.Effect<A, AttemptFailure, R> =>
  Effect.catchTags(effect, {
    EnginePersistenceError: (error: EnginePersistenceError) =>
      InfraFailure.make({
        message: `Runtime store error: could not ${error.operation}`,
        cause: error,
      }),
    RunNotFoundError: (error: RunNotFoundError) => Effect.die(error),
    RunOperationRejectedError: (error: RunOperationRejectedError) => Effect.die(error),
    RunRetryBlockedError: (error: RunRetryBlockedError) => Effect.die(error),
  });
