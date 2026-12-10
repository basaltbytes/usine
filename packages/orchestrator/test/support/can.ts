import { type Can, allowed, refused } from "@usine/core/can";
import { Message, MessageCode } from "@usine/core/message";
import type { RunCan } from "@usine/api/run";
import type { NeedView } from "@usine/api/needs";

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

/** Returns a need's fields without `can`, which its dismissal changes. */
export const withoutCan = ({ can: _can, ...need }: NeedView) => need;

/** Returns needs without `can`, ordered by ID, to compare them as sets. */
export const byId = (needs: ReadonlyArray<NeedView>) =>
  needs.map(withoutCan).sort((a, b) => a.id.localeCompare(b.id));
