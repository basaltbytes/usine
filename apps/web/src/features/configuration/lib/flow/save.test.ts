import { ConfigurationRevisionNumber } from "@usine/config/configuration";
import { StaleRevisionRefusal } from "@usine/orchestrator/operator/http";
import type { Schema } from "effect";
import { expect, it } from "vitest";
import { entityKey } from "~/features/configuration/lib/entities";
import { saveEntities, type EntityStore } from "./save";

const review = entityKey("loop", "usine/review-pr");
const rebase = entityKey("loop", "usine/rebase-pr");
const design = entityKey("label", "needs-design");
const designs = entityKey("label", "needs-designs");

/** A store that, like the configuration store, counts one revision for every change. */
const memoryStore = (values: Map<string, Schema.Json>, head: number) => {
  let revision = head;
  const writes: Array<string> = [];
  const expect = (expected: number) => {
    if (expected !== revision)
      throw StaleRevisionRefusal.make({
        error: "StaleRevision",
        message: "The configuration changed.",
        expected: ConfigurationRevisionNumber.make(expected),
        current: ConfigurationRevisionNumber.make(revision),
      });
  };
  const store: EntityStore = {
    replace: async (key, value, expected) => {
      expect(expected);
      values.set(key.key, value);
      revision += 1;
      writes.push(key.key);
    },
    remove: async (key, expected) => {
      expect(expected);
      values.delete(key.key);
      revision += 1;
      writes.push(`-${key.key}`);
    },
    read: async (key) => ({
      value: values.get(key.key) ?? null,
      number: ConfigurationRevisionNumber.make(revision),
    }),
  };
  /** Changes `key` as another member's revision would. */
  const change = (key: string, value: Schema.Json) => {
    values.set(key, value);
    revision += 1;
  };
  return { store, writes, values, change };
};

const read = (value: Schema.Json) => ({ value, number: ConfigurationRevisionNumber.make(4) });

it("saves every loop read at the same revision, though each save makes a new revision", async () => {
  const { store, writes } = memoryStore(
    new Map([
      [review.key, { agent: "reviewer" }],
      [rebase.key, { agent: "finisher" }],
    ]),
    4,
  );
  const results = await saveEntities(
    [
      {
        id: "review",
        key: review,
        base: read({ agent: "reviewer" }),
        value: { agent: "reviewer", step: 1 },
      },
      {
        id: "rebase",
        key: rebase,
        base: read({ agent: "finisher" }),
        value: { agent: "finisher", step: 2 },
      },
    ],
    store,
  );
  expect(results.map(({ _tag }) => _tag)).toEqual(["Saved", "Saved"]);
  expect(writes).toEqual([review.key, rebase.key]);
});

it("keeps a loop that another revision changed, and saves the others", async () => {
  const { store, writes, change } = memoryStore(
    new Map([
      [review.key, { agent: "reviewer" }],
      [rebase.key, { agent: "finisher" }],
    ]),
    4,
  );
  change(review.key, { agent: "someone-else" });
  const results = await saveEntities(
    [
      {
        id: "review",
        key: review,
        base: read({ agent: "reviewer" }),
        value: { agent: "reviewer", step: 1 },
      },
      {
        id: "rebase",
        key: rebase,
        base: read({ agent: "finisher" }),
        value: { agent: "finisher", step: 2 },
      },
    ],
    store,
  );
  expect(results).toEqual([
    { _tag: "Stale", id: "review", key: review },
    { _tag: "Saved", id: "rebase", key: rebase },
  ]);
  expect(writes).toEqual([rebase.key]);
});

it("reads an entity without a revision first, and creates, replaces, and deletes", async () => {
  const { store, writes, values } = memoryStore(
    new Map([[design.key, { name: "needs-design" }]]),
    4,
  );
  const unread = (value: Schema.Json | null) => ({ value, number: null });
  const results = await saveEntities(
    [
      { id: "create", key: designs, base: unread(null), value: { name: "needs-designs" } },
      {
        id: "remove",
        key: design,
        base: unread({ name: "needs-design" }),
        value: null,
        after: ["create"],
      },
    ],
    store,
  );
  expect(results.map(({ _tag }) => _tag)).toEqual(["Saved", "Saved"]);
  expect(writes).toEqual([designs.key, `-${design.key}`]);
  expect([...values.keys()]).toEqual([designs.key]);
});

it("doesn't send a save whose earlier save failed", async () => {
  const { store, writes } = memoryStore(new Map([[designs.key, { name: "needs-designs" }]]), 4);
  const results = await saveEntities(
    [
      {
        id: "create",
        key: designs,
        base: { value: null, number: null },
        value: { name: "needs-designs" },
      },
      {
        id: "remove",
        key: design,
        base: { value: { name: "needs-design" }, number: null },
        value: null,
        after: ["create"],
      },
    ],
    store,
  );
  expect(results).toEqual([{ _tag: "Stale", id: "create", key: designs }]);
  expect(writes).toEqual([]);
});

it("waits for the save with the id, not for another save of the same entity", async () => {
  const { store, writes } = memoryStore(
    new Map([
      [design.key, { name: "needs-design" }],
      [designs.key, { name: "needs-designs" }],
    ]),
    4,
  );
  const unread = (value: Schema.Json | null) => ({ value, number: null });
  const results = await saveEntities(
    [
      // The label exists, so this create is stale.
      { id: "create", key: design, base: unread(null), value: { name: "needs-design" } },
      { id: "other", key: design, base: unread({ name: "needs-design" }), value: null },
      {
        id: "remove",
        key: designs,
        base: unread({ name: "needs-designs" }),
        value: null,
        after: ["create"],
      },
    ],
    store,
  );
  expect(results.map(({ _tag, id }) => `${id} ${_tag}`)).toEqual(["create Stale", "other Saved"]);
  expect(writes).toEqual([`-${design.key}`]);
});

it("doesn't send a save unless every save it waits for succeeded", async () => {
  const { store, writes, change } = memoryStore(
    new Map([
      [review.key, { agent: "reviewer" }],
      [rebase.key, { agent: "finisher" }],
      [design.key, { name: "needs-design" }],
    ]),
    4,
  );
  change(review.key, { agent: "someone-else" });
  const results = await saveEntities(
    [
      { id: "review", key: review, base: read({ agent: "reviewer" }), value: { agent: "x" } },
      { id: "rebase", key: rebase, base: read({ agent: "finisher" }), value: { agent: "y" } },
      {
        id: "remove",
        key: design,
        base: { value: { name: "needs-design" }, number: null },
        value: null,
        after: ["rebase", "review"],
      },
    ],
    store,
  );
  expect(results.map(({ _tag, id }) => `${id} ${_tag}`)).toEqual(["review Stale", "rebase Saved"]);
  expect(writes).toEqual([rebase.key]);
});
