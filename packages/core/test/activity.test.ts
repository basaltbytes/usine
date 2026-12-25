import { assert, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import {
  activityCategory,
  ActivityActor,
  ActivityCategory,
  ActivityEvent,
  isActivityFailure,
  usineActor,
} from "../src/activity.ts";

const head = "a".repeat(40);
const closed = { outcome: null, failure: null, fixRun: null };

/** Each event as the log stores it, with the group and the failure flag that reads filter by. */
const stored = [
  { type: "run.opened", details: { approval: true }, category: "runs", failed: false },
  { type: "run.approved", details: {}, category: "runs", failed: false },
  { type: "run.retried", details: { edited: true }, category: "runs", failed: false },
  { type: "run.failure-resolved", details: {}, category: "runs", failed: false },
  {
    type: "run.waiting-for-checks",
    details: { pullRequest: 71, head },
    category: "checks",
    failed: false,
  },
  {
    type: "run.closed",
    details: { ...closed, state: "Succeeded", outcome: "passed" },
    category: "runs",
    failed: false,
  },
  {
    type: "run.closed",
    details: { ...closed, state: "Failed", failure: "InfraFailure" },
    category: "runs",
    failed: true,
  },
  {
    type: "run.closed",
    details: { ...closed, state: "HandedOff", fixRun: "run-2" },
    category: "runs",
    failed: false,
  },
  {
    type: "run.closed",
    details: { ...closed, state: "Canceled" },
    category: "runs",
    failed: false,
  },
  {
    type: "attempt.started",
    details: { number: 1, worker: "local", harness: "codex" },
    category: "runs",
    failed: false,
  },
  {
    type: "attempt.failed",
    details: { number: 1, failure: "InfraFailure" },
    category: "runs",
    failed: true,
  },
  { type: "checks.passed", details: { head }, category: "checks", failed: false },
  { type: "checks.failed", details: { head }, category: "checks", failed: true },
  {
    type: "labels.changed",
    details: { added: ["ready"], removed: ["working"] },
    category: "labels",
    failed: false,
  },
  {
    type: "item.moved",
    details: { fromLane: "Ready", toLane: "Review" },
    category: "labels",
    failed: false,
  },
  { type: "item.opened", details: {}, category: "items", failed: false },
  { type: "item.closed", details: {}, category: "items", failed: false },
  { type: "item.reopened", details: {}, category: "items", failed: false },
  { type: "item.merged", details: {}, category: "items", failed: false },
  { type: "item.reviewed", details: { state: "approved" }, category: "items", failed: false },
  {
    type: "item.reviewed",
    details: { state: "changes-requested" },
    category: "items",
    failed: false,
  },
  { type: "loop.paused", details: {}, category: "loops", failed: false },
  { type: "loop.resumed", details: {}, category: "loops", failed: false },
];

const typesWithDetails = [
  ...new Set(
    stored.flatMap(({ type, details }) => (Object.keys(details).length > 0 ? [type] : [])),
  ),
];

// Catches a renamed type or a dropped field, which makes the entries of the last 90 days unreadable
// or incomplete, and an event that a read by category or failure misses.
it.effect.each(stored)(
  "reads a stored $type event $details without loss, in its group",
  ({ type, details, category, failed }) =>
    Effect.gen(function* () {
      const event = yield* Schema.decodeUnknownEffect(ActivityEvent)({ type, details });
      assert.deepStrictEqual<unknown>(event, { type, details });
      const requested = yield* Schema.decodeUnknownEffect(ActivityCategory)(category);
      assert.strictEqual(activityCategory(event.type), requested);
      assert.strictEqual(isActivityFailure(event), failed);
    }),
);

// Catches details that decode to anything, so a read serves an entry without what happened.
it.effect.each(typesWithDetails)("refuses a stored %s event without its details", (type) =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(
      Schema.decodeUnknownEffect(ActivityEvent)({ type, details: {} }),
    );
    assert.instanceOf(error, Schema.SchemaError);
  }),
);

// Catches an actor kind that the log stores but a read refuses.
it.effect.each([
  { kind: "member", name: "ada" },
  { kind: "github", name: "octocat" },
  { kind: "agent", name: "developer" },
  { kind: "usine", name: "usine" },
])("reads a stored $kind actor without loss", (actor) =>
  Effect.gen(function* () {
    const decoded = yield* Schema.decodeUnknownEffect(ActivityActor)(actor);
    assert.deepStrictEqual<unknown>(decoded, actor);
  }),
);

// Catches an entry that names no one as its cause, which is an unknown actor and not an actor.
it.effect("refuses an actor without a name", () =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(
      Schema.decodeEffect(ActivityActor)({ kind: "github", name: "" }),
    );
    assert.instanceOf(error, Schema.SchemaError);
  }),
);

// Catches a name that differs from the one that the migration stored for the earlier entries.
it("names usine as the actor in the same way as the entries that the migration stored", () => {
  assert.deepStrictEqual(usineActor, { kind: "usine", name: "usine" });
});
