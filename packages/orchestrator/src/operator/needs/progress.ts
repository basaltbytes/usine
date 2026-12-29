import { PullRequestGrowth } from "@usine/api/needs";
import type { ItemKey } from "@usine/core/item";
import type { CycleBudgets } from "@usine/engine/cycle-budget";
import type { ItemProjectionReader } from "@usine/engine/item-projection";
import { Effect, Option } from "effect";
import { TriggerSources } from "../../plugins/supervisor.ts";
import type { CycleBudgetFact } from "./fact.ts";

type Progress = Pick<CycleBudgetFact, "growth" | "latestReviewUrl">;

const noProgress: Progress = { growth: null, latestReviewUrl: null };

/**
 * Reads how much the pull request `itemKey` grew since the first run of its current cycle, and its
 * newest review. Both are null for an item whose source reports no pull request.
 */
export const pullRequestProgressFor = Effect.gen(function* () {
  const sources = yield* TriggerSources;
  return Effect.fn("Operator.pullRequestProgress")(function* (
    items: ItemProjectionReader["Service"],
    budgets: Pick<CycleBudgets["Service"], "runSizes">,
    itemKey: ItemKey,
  ) {
    yield* Effect.annotateCurrentSpan({ itemKey });
    const stored = yield* items.get(itemKey);
    const reading = Option.flatMap(stored, ({ source, stream, payload }) =>
      sources.pullRequest(source, stream, payload),
    );
    if (Option.isNone(reading)) return noProgress;
    const { size, latestReview } = reading.value;
    const latestReviewUrl = Option.getOrNull(Option.map(latestReview, String));
    const [first] = yield* budgets.runSizes(itemKey);
    if (first === undefined || Option.isNone(first.size)) {
      yield* Effect.logDebug("The first run of the cycle recorded no size; growth isn't shown", {
        itemKey,
        runId: first?.runId,
      });
      return { growth: null, latestReviewUrl } satisfies Progress;
    }
    return {
      growth: PullRequestGrowth.between(first.size.value, size),
      latestReviewUrl,
    } satisfies Progress;
  });
});
