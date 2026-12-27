import type { RunSummaryView } from "@usine/api/run";
import type { StalledItemView } from "@usine/api/desk";
import type { Harness } from "@usine/core/agent/brain";
import { Match } from "effect";
import { agoLabel } from "~/lib/strings";
import { machineCreationLine } from "~/lib/workers/strings";
import { approvalAskLine, upgradeWaitLine, failureReason, stopWaitLine } from "~/lib/runs/strings";
import { runActivityAt } from "~/lib/tasks/model";

const isQuestion = (run: RunSummaryView): boolean => {
  const outcome = run.attempts.at(-1)?.outcome;
  return outcome?._tag === "Failed" && outcome.failure._tag === "QuestionFailure";
};

/** Returns whether the stall fragment already starts with the Loop name, as `review paused` does, so callers do not prefix it. */
export const stallNamesLoop = ({ reason }: StalledItemView): boolean =>
  reason._tag === "LoopPaused";

/** Returns a short fragment that states why a matched Item is stalled. */
export const stallSentence = (
  { loop, reason }: StalledItemView,
  now: number,
  harnessLabel: (id: Harness) => string,
): string =>
  Match.valueTags(reason, {
    AwaitingApproval: ({ run }) => approvalAskLine(run.approvalDecision) ?? "Waiting for approval",
    SuppressedForOperator: ({ run }) =>
      isQuestion(run) ? "Question from the agent" : "Blocked by the agent",
    ConfigurationHeld: ({ run }) =>
      `Held: ${harnessLabel(run.agentBrain.harness)} refused agent ${run.agent} ${agoLabel(runActivityAt(run), now)}. Edit agent ${run.agent}, or update ${harnessLabel(run.agentBrain.harness)} on the worker and retry`,
    CycleBudgetUsedUp: ({ ask }) => {
      const refunded = ask.counts.reduce((sum, count) => sum + count.refunded, 0);
      return refunded === 0
        ? `Cycle budget used, ${ask.limit} rounds`
        : `Cycle budget used, ${ask.counts.reduce((sum, count) => sum + count.admitted, 0)} charged, ${refunded} refunded`;
    },
    RunFailed: ({ run }) => {
      const outcome = run.attempts.at(-1)?.outcome;
      const why = outcome?._tag === "Failed" ? `: ${failureReason(outcome.failure)}` : "";
      return `Failed ${agoLabel(runActivityAt(run), now)}${why}`;
    },
    ClosedUnchanged: ({ run }) =>
      `${run.state._tag === "Succeeded" ? "Succeeded" : "Canceled"} ${agoLabel(runActivityAt(run), now)}, unchanged since`,
    LoopPaused: () => `${loop} paused`,
    WaitingForStop: ({ run, stop }) => stopWaitLine(run.id, stop),
    WaitingForUpgrade: ({ wait }) => upgradeWaitLine(wait),
    QueuedForWorker: ({ ahead, creating, priority }) =>
      creating !== null
        ? machineCreationLine(creating, now)
        : [
            "Waiting for a free worker slot",
            ...(priority === null ? [] : [`priority ${priority}`]),
            ...(ahead === null
              ? []
              : [
                  ahead === 0 ? "next in queue" : `behind ${ahead} ${ahead === 1 ? "run" : "runs"}`,
                ]),
          ].join(", "),
    BehindRun: ({ loop: blocking }) => `Waiting for ${blocking} to finish on this item`,
    AwaitingPoll: () => "Waiting for the next poll",
  });
