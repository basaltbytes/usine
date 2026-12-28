import { AgentFailure, InfraFailure } from "@usine/core/attempt/failure";
import type { ReattachmentError } from "@usine/executor";
import { Match } from "effect";

// Only errors that a retry can avoid become the `InfraFailure` that the engine retries. A Worker
// out of disk space waits for a preflight that passes, so the retry can run there or elsewhere.
export const asAttemptFailure = (error: ReattachmentError): AgentFailure | InfraFailure =>
  Match.valueTags(error, {
    ReattachmentLimitPassed: ({ message }) => InfraFailure.make({ message, cause: error }),
    WorkerCapabilityError: ({ capability, message }) =>
      capability === "disk"
        ? InfraFailure.make({ message, cause: error })
        : AgentFailure.make({ message }),
    CredentialUnavailableError: ({ reason, message }) =>
      reason === "refused"
        ? AgentFailure.make({ message })
        : InfraFailure.make({ message, cause: error }),
    ExecutorOperationError: ({ operation, message }) =>
      InfraFailure.make({ message: `Executor ${operation} failed: ${message}`, cause: error }),
  });
