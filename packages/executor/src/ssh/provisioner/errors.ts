import type { WorkerName } from "@usine/core/worker";
import { Schema } from "effect";
import {
  ExecutorOperationError,
  type MachineUnavailableError,
  WorkerCapabilityError,
} from "../../executor.ts";
import { AccessRefused } from "../../reattachment.ts";
import type { ProviderApiError } from "./model.ts";

/** Returns the failure of `operation` that `error` caused. */
export const operationError =
  (operation: "prepare" | "cleanup") => (error: { readonly message: string }) =>
    ExecutorOperationError.make({ operation, message: error.message, cause: error });

type LocateError =
  | ExecutorOperationError
  | MachineUnavailableError
  | ProviderApiError
  | WorkerCapabilityError;

/**
 * Returns the failure of a preparation that couldn't locate its machine: a `provider` capability
 * error caused by `AccessRefused` if the provider refuses the access.
 */
export const locateError =
  (worker: WorkerName) =>
  (error: LocateError): ExecutorOperationError | WorkerCapabilityError => {
    if (error._tag === "WorkerCapabilityError" && Schema.is(AccessRefused)(error.cause))
      return error;
    return error._tag === "ProviderApiError" && error.refused
      ? WorkerCapabilityError.make({
          worker,
          capability: "provider",
          message: error.message,
          cause: AccessRefused.make({ message: error.message }),
        })
      : operationError("prepare")(error);
  };
