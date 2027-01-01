import { catalog } from "@usine/agents/harness";
import type { Agent } from "@usine/core/agent";
import { type BrainOptions, BrainSpec, Effort } from "@usine/core/agent/brain";
import { AttemptSucceeded } from "@usine/core/attempt/outcome";
import { LoopName } from "@usine/core/loop";
import * as RunState from "@usine/core/run/state";
import { assert, it } from "@effect/vitest";
import { runStatisticsView } from "../../src/operator/statistics/runs.ts";
import { agentOf, at, gpt, summary } from "./fixtures.ts";

// Catches a group per order of the same options, and attempts that are counted with another effort.
it("groups the attempts by harness, model, and options, with one group for those without any", () => {
  const withOptions = (options: BrainOptions) =>
    agentOf("developer", BrainSpec.make({ ...gpt, options }));
  const high = Effort.make("high");
  // A brain always has its effort first, so only the other options can have another order.
  const plans: ReadonlyArray<Agent> = [
    withOptions({}),
    withOptions({ effort: high, fast: true, tier: "flex" }),
    withOptions({}),
    withOptions({ tier: "flex", fast: true, effort: high }),
    withOptions({}),
    withOptions({ effort: high }),
  ];
  const source = summary({
    id: "options",
    item: 829,
    loop: LoopName.make("start-dev"),
    agent: withOptions({}),
    state: RunState.Succeeded.make(),
    openedAt: "25T08:00",
    closedAt: "25T09:00",
    attempts: plans.map((agent) => ({
      agent,
      worker: "w1",
      startedAt: "25T08:01",
      endedAt: "25T09:00",
      outcome: AttemptSucceeded.make(),
    })),
  });
  const { brains } = runStatisticsView({
    window: "7d",
    now: at("25T12:00"),
    runs: [source],
    usage: new Map(),
    workers: [],
    pools: catalog.pools,
  });
  assert.deepStrictEqual(
    brains.map(({ brain, outcomes }) => [
      brain.options.map(({ valueLabel }) => valueLabel),
      outcomes.succeeded,
    ]),
    [
      [[], 3],
      [["High", "true", "flex"], 2],
      [["High"], 1],
    ],
  );
});
