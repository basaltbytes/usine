import { AgentFailure, InfraFailure } from "@usine/core/attempt/failure";
import type { ReattachmentError, WorkerCapability, WorkerCapabilityError } from "@usine/executor";
import { Match } from "effect";

const HOLDING: ReadonlySet<WorkerCapability> = new Set(["disk", "container"]);

/**
 * Returns whether `error`, from the preparation of an Attempt, keeps its Worker out of scheduling
 * until a preflight passes: the machine lacks disk space, or can't run containers from its image.
 */
export const holdsWorker = (error: ReattachmentError): error is WorkerCapabilityError =>
  error._tag === "WorkerCapabilityError" && HOLDING.has(error.capability);

// Only errors that a retry can avoid become the `InfraFailure` that the engine retries. A Worker
// that `holdsWorker` applies to waits for a preflight that passes, so the retry can run there or
// elsewhere.
export const asAttemptFailure = (error: ReattachmentError): AgentFailure | InfraFailure =>
  Match.valueTags(error, {
    ReattachmentLimitPassed: ({ message }) => InfraFailure.make({ message, cause: error }),
    WorkerCapabilityError: ({ capability, message }) =>
      HOLDING.has(capability)
        ? InfraFailure.make({ message, cause: error })
        : AgentFailure.make({ message }),
    CredentialUnavailableError: ({ reason, message }) =>
      reason === "refused"
        ? AgentFailure.make({ message })
        : InfraFailure.make({ message, cause: error }),
    ExecutorOperationError: ({ operation, message }) =>
      InfraFailure.make({ message: `Executor ${operation} failed: ${message}`, cause: error }),
  });
