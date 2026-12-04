import { ConfigurationRevisionNumber } from "@usine/config/configuration";
import { LoopName } from "@usine/core/loop";
import { StaleRevisionRefusal } from "@usine/orchestrator/operator/http";
import type { Schema } from "effect";
import { expect, it } from "vitest";
import { saveLoops, type LoopStore } from "./save";

const review = LoopName.make("usine/review-pr");
const rebase = LoopName.make("usine/rebase-pr");

/** A store that, like the configuration store, counts one revision for every change. */
const memoryStore = (values: Map<LoopName, Schema.Json>, head: number) => {
  let revision = head;
  const writes: Array<LoopName> = [];
  const store: LoopStore = {
    replace: async (loop, value, expected) => {
      if (expected !== revision)
        throw StaleRevisionRefusal.make({
          error: "StaleRevision",
          message: "The configuration changed.",
          expected,
          current: ConfigurationRevisionNumber.make(revision),
        });
      values.set(loop, value);
      revision += 1;
      writes.push(loop);
    },
    read: async (loop) => ({
      value: values.get(loop) ?? null,
      number: ConfigurationRevisionNumber.make(revision),
    }),
  };
  /** Changes `loop` as another member's revision would. */
  const change = (loop: LoopName, value: Schema.Json) => {
    values.set(loop, value);
    revision += 1;
  };
  return { store, writes, change };
};

const read = (value: Schema.Json) => ({ value, number: ConfigurationRevisionNumber.make(4) });

it("saves every loop read at the same revision, though each save makes a new revision", async () => {
  const { store, writes } = memoryStore(
    new Map([
      [review, { agent: "reviewer" }],
      [rebase, { agent: "finisher" }],
    ]),
    4,
  );
  const results = await saveLoops(
    [
      { loop: review, base: read({ agent: "reviewer" }), value: { agent: "reviewer", step: 1 } },
      { loop: rebase, base: read({ agent: "finisher" }), value: { agent: "finisher", step: 2 } },
    ],
    store,
  );
  expect(results.map(({ _tag }) => _tag)).toEqual(["Saved", "Saved"]);
  expect(writes).toEqual([review, rebase]);
});

it("keeps a loop that another revision changed, and saves the others", async () => {
  const { store, writes, change } = memoryStore(
    new Map([
      [review, { agent: "reviewer" }],
      [rebase, { agent: "finisher" }],
    ]),
    4,
  );
  change(review, { agent: "someone-else" });
  const results = await saveLoops(
    [
      { loop: review, base: read({ agent: "reviewer" }), value: { agent: "reviewer", step: 1 } },
      { loop: rebase, base: read({ agent: "finisher" }), value: { agent: "finisher", step: 2 } },
    ],
    store,
  );
  expect(results).toEqual([
    { _tag: "Stale", loop: review },
    { _tag: "Saved", loop: rebase },
  ]);
  expect(writes).toEqual([rebase]);
});
