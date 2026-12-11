import { coreMessage } from "@usine/api/messages";
import type { KnownRunStateView } from "@usine/api/run";
import type { Message } from "@usine/core/message";
import * as RunState from "@usine/core/run/state";
import { Match, Option } from "effect";

const shown = <const Tag extends KnownRunStateView["_tag"]>(_tag: Tag, label: Message) => ({
  _tag,
  label,
});

/** Returns how views show `state`: its tag, and its label rendered from the state's catalog entry. */
export const runStateView = (state: RunState.RunState): KnownRunStateView =>
  Match.valueTags(state, {
    Pending: () => shown("Pending", coreMessage("run.state.pending", {})),
    Waiting: () => shown("Waiting", coreMessage("run.state.waiting", {})),
    Queued: () => shown("Queued", coreMessage("run.state.queued", {})),
    Running: () => shown("Running", coreMessage("run.state.running", {})),
    AwaitingCi: ({ handoff }) =>
      shown("AwaitingCi", coreMessage("run.state.awaiting_ci", { head: handoff.head })),
    Succeeded: () => shown("Succeeded", coreMessage("run.state.succeeded", {})),
    HandedOff: ({ fixLoop, fixRunId, head }) =>
      shown("HandedOff", coreMessage("run.state.handed_off", { fixLoop, fixRunId, head })),
    Failed: ({ pickableOutcomes, unfinishedCi }) =>
      shown(
        "Failed",
        coreMessage("run.state.failed", {
          outcomePick: Option.isSome(pickableOutcomes),
          unfinishedCi: Option.isSome(unfinishedCi),
        }),
      ),
    Canceled: ({ reason }) =>
      shown("Canceled", coreMessage("run.state.canceled", { reason: reason._tag })),
  });
