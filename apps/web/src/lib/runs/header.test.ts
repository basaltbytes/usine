import { coreMessage } from "@usine/api/messages";
import {
  PoolUsageView,
  RunDetailView,
  RunUsageView,
  RunView,
  UnconfirmedStopView,
} from "@usine/api/run";
import { BillingPool } from "@usine/core/agent/pool";
import { TokenCount } from "@usine/core/agent/session";
import { AttemptNumber } from "@usine/core/attempt";
import { WorkerName } from "@usine/core/worker";
import { assert, describe, it } from "vitest";
import { headerFixture, type HeaderState } from "~/components/runs/header/fixture";
import { runHeaderFacts } from "~/lib/runs/header";
import { runState } from "~/lib/testing/run-state";

type Change = {
  readonly run?: Partial<ConstructorParameters<typeof RunView>[0]>;
  readonly detail?: Partial<ConstructorParameters<typeof RunDetailView>[0]>;
  readonly reconnecting?: boolean;
};

const factsOf = (state: HeaderState, { run, detail, reconnecting = false }: Change = {}) => {
  const fixture = headerFixture(state);
  return runHeaderFacts(
    RunDetailView.make({
      ...fixture.detail,
      ...detail,
      run: RunView.make({ ...fixture.detail.run, ...run }),
    }),
    fixture.overview,
    reconnecting,
    (id) => id,
  );
};

describe("runHeaderFacts", () => {
  it("says in one word what keeps an open run from working, and why in a sentence", () => {
    const queued = factsOf("approval", { run: { state: runState("Queued") } });
    assert.deepStrictEqual([queued.word, queued.note], ["Queued", "Queued, no free worker"]);
    const paused = factsOf("approval", { run: { state: runState("Queued"), loopPaused: true } });
    assert.deepStrictEqual([paused.word, paused.note], ["Paused", "Held while the loop is paused"]);
    // A pause doesn't stop an attempt that runs.
    assert.strictEqual(factsOf("running", { run: { loopPaused: true } }).word, "Running");
    const { detail } = headerFixture("second");
    const stopping = factsOf("approval", {
      run: { state: runState("Queued") },
      detail: {
        unconfirmedStop: UnconfirmedStopView.make({
          runId: detail.run.id,
          attemptNumber: AttemptNumber.make(1),
          worker: WorkerName.make("local"),
        }),
      },
    });
    assert.deepStrictEqual(
      [stopping.word, stopping.note],
      ["Stopping", "Waiting for attempt 1 to stop on local"],
    );
  });

  it("reconnects while the page or the server lost the attempt", () => {
    assert.strictEqual(factsOf("running", { reconnecting: true }).word, "Reconnecting");
    assert.strictEqual(
      factsOf("running", {
        run: {
          reconnecting: coreMessage("run.reconnecting", { worker: "boat-pool", error: "Lost." }),
        },
      }).word,
      "Reconnecting",
    );
    // A closed run has no attempt to reach.
    assert.strictEqual(factsOf("failed", { reconnecting: true }).word, "Failed");
  });

  it("leaves the price out when a pool with tokens has none", () => {
    const { detail } = headerFixture("running");
    const unpriced = PoolUsageView.make({
      pool: BillingPool.make("other"),
      label: "Other",
      tokens: TokenCount.make(10),
      cost: null,
    });
    assert.strictEqual(factsOf("running").cost, "$4.12");
    assert.isNull(
      factsOf("running", {
        detail: {
          usage: RunUsageView.make({
            ...detail.usage,
            pools: [...detail.usage.pools, unpriced],
          }),
        },
      }).cost,
    );
  });

  it("names the pull request that a run waits for CI on before the run records it", () => {
    const { number, state } = factsOf("ci").pullRequest ?? {};
    assert.deepStrictEqual([number, state], [2048, "pr-open"]);
  });

  it("shows no reason for an approval saved before its decision was", () => {
    assert.isNull(factsOf("approval", { run: { approvalDecision: null } }).reason);
  });
});
