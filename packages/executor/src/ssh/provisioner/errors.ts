import type { MachineProvider, WorkerName } from "@usine/core/worker";
import { Clock, Duration, Effect, Result, Schema } from "effect";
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

/** The waits before the second and the third try of `retryUnanswered`. */
const UNANSWERED_RETRY_DELAYS = [Duration.millis(500), Duration.seconds(1)];

/**
 * Tries `check`, the check of a Worker's provider, up to 3 times while it fails because the provider
 * doesn't answer. Doesn't try again once the check has taken 5 seconds: a provider that hangs fails
 * with its own reason, and the retries of the Worker's check follow.
 */
export const retryUnanswered = Effect.fn("SshExecutor.retryUnanswered")(function* <
  A,
  E extends { readonly _tag: string },
  R,
>(worker: WorkerName, check: Effect.Effect<A, E | WorkerCapabilityError, R>) {
  yield* Effect.annotateCurrentSpan({ worker });
  const startedAt = yield* Clock.currentTimeMillis;
  for (let tries = 1; ; tries += 1) {
    const result = yield* Effect.result(check);
    if (Result.isSuccess(result)) return result.success;
    const error = result.failure;
    if (!isUnanswered(error)) return yield* Effect.fail(error);
    const elapsedMillis = (yield* Clock.currentTimeMillis) - startedAt;
    const delay = UNANSWERED_RETRY_DELAYS[tries - 1];
    const fields = { worker, tries, elapsedMillis, message: error.message };
    if (delay === undefined || elapsedMillis >= UNANSWERED_RETRY_MILLIS) {
      yield* Effect.logInfo(
        "The provider of the Worker didn't answer its check; the check fails without another try",
        fields,
      );
      return yield* error;
    }
    yield* Effect.logInfo("The provider of the Worker didn't answer its check; trying again", {
      ...fields,
      retryAfterMillis: Duration.toMillis(delay),
    });
    yield* Effect.sleep(delay);
  }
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
