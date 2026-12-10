import type { UpgradeDrain } from "@usine/engine/engine";
import type { AttentionAcknowledgements } from "@usine/engine/attention";
import { partitionNeeds } from "../attention.ts";
import { UpgradeDrainFact } from "../needs/fact.ts";
import { ReadyOverview } from "@usine/api/overview";
import { DateTime, Effect } from "effect";

export const upgradeAttentionFor = (
  read: Effect.Effect<UpgradeDrain | null>,
  acknowledgements: Pick<AttentionAcknowledgements["Service"], "list">,
) =>
  Effect.fn("Operator.upgradeAttention")(function* (overview: ReadyOverview) {
    const drain = yield* read;
    if (drain === null || drain.runIds.length === 0) return overview;
    const now = yield* DateTime.now;
    if (DateTime.toEpochMillis(now) - DateTime.toEpochMillis(drain.wait.since) < 10 * 60_000)
      return overview;
    yield* Effect.annotateCurrentSpan({
      target: drain.wait.target,
      deferredRuns: drain.runIds.length,
    });
    const need = UpgradeDrainFact.make({
      id: "upgrade-drain",
      wait: drain.wait,
      deferredRuns: drain.runIds.length,
    });
    const storedAcknowledgements = yield* acknowledgements.list;
    const { needsYou, dismissedNeeds } = partitionNeeds(
      [need],
      storedAcknowledgements,
      overview.projects,
    );
    return ReadyOverview.make({
      ...overview,
      needsYou: [...overview.needsYou, ...needsYou],
      dismissedNeeds: [...overview.dismissedNeeds, ...dismissedNeeds],
    });
  });
