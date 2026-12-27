import type { MachineProvider, WorkerName } from "@usine/core/worker";
import { Clock, Duration, Effect, Schedule, Schema } from "effect";
import {
  ExecutorOperationError,
  MachineUnavailableError,
  WorkerCapabilityError,
} from "../../executor.ts";
import { AccessRefused, CheckoutGone } from "../../reattachment.ts";
import { ProviderUnanswered } from "./http.ts";
import type { ProviderApiError } from "./model.ts";

/** Returns the failure of `operation` that `error` caused. */
export const operationError =
  (operation: "prepare" | "cleanup") => (error: { readonly message: string }) =>
    ExecutorOperationError.make({ operation, message: error.message, cause: error });

/** Whether `error` is the failure of a provider's check that got no answer. */
const isUnanswered = (error: { readonly _tag: string }): error is WorkerCapabilityError =>
  Schema.is(WorkerCapabilityError)(error) && Schema.is(ProviderUnanswered)(error.cause);

/** How long the check of a provider can have taken for `retryUnanswered` to try it again. */
const UNANSWERED_RETRY_MILLIS = 5000;

/**
 * Tries `check`, the check of a Worker's provider, up to 3 times while the provider doesn't answer,
 * so that one lost request doesn't make the Worker unavailable. A check that has taken 5 seconds
 * isn't tried again: a provider that hangs fails with its own reason.
 */
export const retryUnanswered = <A, E extends { readonly _tag: string }, R>(
  worker: WorkerName,
  check: Effect.Effect<A, E | WorkerCapabilityError, R>,
): Effect.Effect<A, E | WorkerCapabilityError, R> =>
  Effect.gen(function* () {
    const startedAt = yield* Clock.currentTimeMillis;
    return yield* check.pipe(
      Effect.tapError((error) =>
        isUnanswered(error)
          ? Effect.logInfo("The provider of the Worker didn't answer its check", {
              worker,
              message: error.message,
            })
          : Effect.void,
      ),
      Effect.retry({
        times: 2,
        schedule: Schedule.exponential("500 millis"),
        while: (error) =>
          Clock.currentTimeMillis.pipe(
            Effect.map((now) => isUnanswered(error) && now - startedAt < UNANSWERED_RETRY_MILLIS),
          ),
      }),
    );
  });

/** Returns the failure of a machine that didn't answer within `readyTimeout`. */
export const machineTimedOut = (
  worker: WorkerName,
  provider: MachineProvider,
  readyTimeout: Duration.Duration,
) =>
  MachineUnavailableError.make({
    worker,
    provider,
    reason: "timeout",
    message: `The new ${provider} machine of worker "${worker}" didn't answer through its remote shell within ${Duration.format(readyTimeout)}`,
  });

type LocateError =
  | ExecutorOperationError
  | MachineUnavailableError
  | ProviderApiError
  | WorkerCapabilityError;

/** Whether the provider refuses the access that locating the machine needs. */
const isRefused = (error: LocateError): boolean =>
  (error._tag === "ProviderApiError" && error.refused) ||
  (error._tag === "MachineUnavailableError" && error.finding === "refused");

/**
 * Returns the failure of a preparation that couldn't locate its machine: a `provider` capability
 * error caused by `AccessRefused` if the provider refuses the access, and an operation error
 * caused by `CheckoutGone` if the machine ended.
 */
export const locateError =
  (worker: WorkerName) =>
  (error: LocateError): ExecutorOperationError | WorkerCapabilityError => {
    if (error._tag === "WorkerCapabilityError" && Schema.is(AccessRefused)(error.cause))
      return error;
    if (isRefused(error))
      return WorkerCapabilityError.make({
        worker,
        capability: "provider",
        message: error.message,
        cause: AccessRefused.make({ message: error.message }),
      });
    return error._tag === "MachineUnavailableError" && error.finding === "ended"
      ? ExecutorOperationError.make({
          operation: "prepare",
          message: error.message,
          cause: CheckoutGone.make({ missing: `running machine of worker ${worker}` }),
        })
      : operationError("prepare")(error);
  };
