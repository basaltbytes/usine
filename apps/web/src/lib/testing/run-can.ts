import type { RunCan } from "@usine/api/run";
import { type Can, allowed, refused } from "@usine/core/can";
import { Message, MessageCode } from "@usine/core/message";

const notAllowed = refused(
  Message.make({
    code: MessageCode.make("run.not_allowed"),
    data: {},
    message: "The run's state doesn't allow this.",
  }),
);

/** Which operations a fixture run allows; an operation that it leaves out keeps its `base` entry. */
export type RunAllows = { readonly [Operation in keyof RunCan]?: boolean };

/**
 * Returns a run's `can` that allows each operation that `allows` sets to true, refuses each that
 * it sets to false, and takes every other entry from `base`, or refuses it without one.
 */
export const runCan = (allows: RunAllows, base?: RunCan): RunCan => {
  const entry = (operation: keyof RunCan): Can => {
    const given = allows[operation];
    if (given === undefined) return base?.[operation] ?? notAllowed;
    return given ? allowed : notAllowed;
  };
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
