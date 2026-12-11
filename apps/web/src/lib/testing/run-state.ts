import { coreMessage } from "@usine/api/messages";
import type { KnownRunStateView, RunStateTag } from "@usine/api/run";
import type { Message } from "@usine/core/message";

const labels = {
  Pending: () => coreMessage("run.state.pending", {}),
  Waiting: () => coreMessage("run.state.waiting", {}),
  Queued: () => coreMessage("run.state.queued", {}),
  Running: () => coreMessage("run.state.running", {}),
  AwaitingCi: () => coreMessage("run.state.awaiting_ci", { head: "a1b2c3d4e5f6" }),
  Succeeded: () => coreMessage("run.state.succeeded", {}),
  HandedOff: () =>
    coreMessage("run.state.handed_off", {
      fixLoop: "fix-ci",
      fixRunId: "fix-run",
      head: "a1b2c3d4e5f6",
    }),
  Failed: () => coreMessage("run.state.failed", { outcomePick: false, unfinishedCi: false }),
  Canceled: () => coreMessage("run.state.canceled", { reason: "OperatorCanceled" }),
} satisfies { readonly [Tag in RunStateTag]: () => Message };

/** Returns the run state `tag` as the server sends it, with the label of its catalog entry. */
export const runState = (tag: RunStateTag): KnownRunStateView => ({
  _tag: tag,
  label: labels[tag](),
});
