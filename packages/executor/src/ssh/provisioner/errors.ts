import type { MachineProvider, WorkerName } from "@usine/core/worker";
import { Duration, Schema } from "effect";
import {
  ExecutorOperationError,
  MachineUnavailableError,
  WorkerCapabilityError,
} from "../../executor.ts";
import { AccessRefused, CheckoutGone } from "../../reattachment.ts";
import type { ProviderApiError } from "./model.ts";

/** Returns the failure of `operation` that `error` caused. */
export const operationError =
  (operation: "prepare" | "cleanup") => (error: { readonly message: string }) =>
    ExecutorOperationError.make({ operation, message: error.message, cause: error });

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
