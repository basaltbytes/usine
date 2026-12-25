import type { WorkerName } from "@usine/core/worker";
import {
  ExecutorOperationError,
  type MachineUnavailableError,
  WorkerCapabilityError,
} from "../../executor.ts";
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
 * error if the provider refuses the access, which a retry repeats.
 */
export const locateError =
  (worker: WorkerName) =>
  (error: LocateError): ExecutorOperationError | WorkerCapabilityError => {
    if (error._tag === "WorkerCapabilityError" && error.capability === "provider") return error;
    const refused =
      (error._tag === "ProviderApiError" && error.refused) ||
      (error._tag === "MachineUnavailableError" && error.reason === "refused");
    return refused
      ? WorkerCapabilityError.make({
          worker,
          capability: "provider",
          message: error.message,
          cause: error,
        })
      : operationError("prepare")(error);
  };
