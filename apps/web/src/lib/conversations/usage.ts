import { Option } from "effect";
import type { Turn } from "./timeline";

/** The latest two reports are cumulative. A turn canceled in the queue has no report. */
export const conversationUsage = (turns: ReadonlyArray<Turn>) => {
  const [latest, previous] = [...turns]
    .sort((left, right) => right.message - left.message)
    .flatMap(({ state }) => ("usage" in state ? Option.toArray(state.usage) : []));
  if (latest === undefined) return undefined;

  const costUsd = Option.getOrUndefined(latest.costUsd);
  const previousCost = previous === undefined ? 0 : Option.getOrUndefined(previous.costUsd);
  const tokens = latest.totalTokens - (previous?.totalTokens ?? 0);
  return {
    total: { tokens: latest.totalTokens, costUsd },
    lastTurn: {
      tokens: tokens >= 0 ? tokens : undefined,
      costUsd:
        costUsd !== undefined && previousCost !== undefined && costUsd >= previousCost
          ? costUsd - previousCost
          : undefined,
    },
    breakdown: Option.getOrUndefined(latest.breakdown),
    context: Option.getOrUndefined(latest.context),
  };
};

export type Usage = NonNullable<ReturnType<typeof conversationUsage>>;
