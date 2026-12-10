import { type Can, allowed, refused } from "@usine/core/can";
import { Message, MessageCode } from "@usine/core/message";
import type { RunCan } from "@usine/api/run";

const notAllowed = refused(
  Message.make({
    code: MessageCode.make("run.not_allowed"),
    data: {},
    message: "The run's state doesn't allow this.",
  }),
);

/** Returns a run's `can` that allows the operations in `allows` and refuses every other one. */
export const runCan = (allows: ReadonlyArray<keyof RunCan>): RunCan => {
  const entry = (operation: keyof RunCan): Can =>
    allows.includes(operation) ? allowed : notAllowed;
  return {
    approve: entry("approve"),
    retry: entry("retry"),
    retryWithCurrentAgent: entry("retryWithCurrentAgent"),
    editAndRetry: entry("editAndRetry"),
    resolveFailure: entry("resolveFailure"),
    applyCiLabels: entry("applyCiLabels"),
    pickOutcome: entry("pickOutcome"),
    cancel: entry("cancel"),
    runAgain: entry("runAgain"),
    intervene: entry("intervene"),
  };
};
