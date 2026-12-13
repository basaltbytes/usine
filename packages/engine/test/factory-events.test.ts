import { assert, it } from "@effect/vitest";
import { AttentionRevision } from "@usine/core/attention";
import {
  FactoryDepth,
  FactoryEventCursor,
  FactoryEventSequence,
  NeedId,
  NeedKind,
} from "@usine/core/factory-event";
import { rawItemRef } from "@usine/core/item";
import { RunId } from "@usine/core/run";
import { Effect, Layer, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { localSqliteLayer } from "../src/database/local-sqlite.ts";
import { Submission } from "../src/engine/submission.ts";
import { FactoryEvents } from "../src/factory-events.ts";
import { RunStore } from "../src/store/store.ts";
import { submission, undeclaredPools, withInstance } from "./support.ts";

it("accepts zero only for initial cursors and external trigger depths", () => {
  assert.isTrue(Option.isSome(FactoryEventCursor.makeOption(0)));
  assert.isTrue(Option.isNone(FactoryEventSequence.makeOption(0)));
  assert.isFalse(Schema.is(FactoryEventCursor)(-1));
  assert.isTrue(Option.isNone(FactoryDepth.makeOption(-1)));
  assert.isTrue(Option.isSome(FactoryDepth.makeOption(0)));
});

it.live("commits run closures and pairs need episodes", () =>
  withInstance((directory) =>
    Effect.gen(function* () {
      const events = yield* FactoryEvents;
      const store = yield* RunStore;
      const sql = yield* SqlClient.SqlClient;
      const id = RunId.make("factory-run");
      const input = submission({ number: 42 });
      const subject = Option.some(rawItemRef(input.itemKey));
      yield* store.recordAndClaim(
        Submission.make({ ...input, subject, factoryDepth: FactoryDepth.make(1) }),
        id,
      );
      yield* sql`CREATE TRIGGER reject_event BEFORE INSERT ON usine_factory_events BEGIN SELECT RAISE(ABORT,'rollback'); END`;
      yield* store.cancel(id).pipe(Effect.flip);
      const last = yield* events.latest;
      assert.strictEqual(last, 0);
      const open = yield* store.snapshot(id);
      assert.isTrue(Option.isNone(open.closedAt));
      yield* sql`DROP TRIGGER reject_event`;
      yield* store.cancel(id);
      const [row] = yield* events.after(0, ["run.closed"]);
      assert(row?.event._tag === "RunClosed");
      assert.strictEqual(row.event.depth, 2);
      assert.strictEqual(row.event.run.state, "Canceled");
      assert.deepStrictEqual(row.event.subject, subject);
      const first = {
        id: NeedId.make("failure"),
        revision: AttentionRevision.make("one"),
        kind: NeedKind.make("RunFailureNeed"),
        need: {},
        run: Option.some(id),
        subject: Option.none(),
      };
      yield* events.reconcile([first]);
      yield* events.reconcile([first]);
      const second = { ...first, revision: AttentionRevision.make("two") };
      yield* events.reconcile([second]);
      const needs = yield* events.after(0, ["need.opened", "need.closed"]);
      assert.deepStrictEqual(
        needs.map(({ event, baseline }) => [event._tag, event.depth, baseline]),
        [
          ["NeedOpened", 2, true],
          ["NeedOpened", 2, false],
          ["NeedClosed", 2, true],
        ],
      );
      const [previous, current, closed] = needs;
      assert(
        previous !== undefined && current !== undefined && closed?.event._tag === "NeedClosed",
      );
      assert.strictEqual(closed.event.revision, "one");
      const previousPayload = yield* events.current(previous.event.sequence, "need.opened");
      assert.isTrue(Option.isNone(previousPayload));
      const currentPayload = yield* events.current(current.event.sequence, "need.opened");
      assert.isTrue(Option.isSome(currentPayload));
      yield* events.reconcile([first, first]);
      yield* events.reconcile([first]);
      const reopened = yield* events.after(closed.event.sequence, ["need.opened"]);
      assert.strictEqual(reopened.length, 1);
      const [again] = reopened;
      assert(again?.event._tag === "NeedOpened");
      assert.strictEqual(again.event.revision, first.revision);
      assert.strictEqual(again.baseline, false);
      const originalEpisode = yield* events.current(previous.event.sequence, "need.opened");
      const nextEpisode = yield* events.current(again.event.sequence, "need.opened");
      assert.isTrue(Option.isNone(originalEpisode));
      assert.isTrue(Option.isSome(nextEpisode));
      yield* events.unwatch;
      const third = { ...first, revision: AttentionRevision.make("three") };
      yield* events.reconcile([third]);
      const [baseline] = yield* events.after(again.event.sequence, ["need.opened"]);
      assert.strictEqual(baseline?.baseline, true);
      yield* sql`UPDATE usine_factory_events SET recorded_at = '2000-01-01T00:00:00.000Z'`;
      yield* events.sweep;
      yield* events.reconcile([third]);
      const retained = yield* events.after(0, ["need.opened", "need.closed"]);
      assert.deepStrictEqual(
        retained.map(({ event }) => event.sequence),
        [baseline?.event.sequence],
      );
      yield* events.reconcile([]);
      const [ended] = yield* events.after(closed.event.sequence, ["need.closed"]);
      assert(ended?.event._tag === "NeedClosed");
      assert.strictEqual(ended.event.revision, third.revision);
      const rowPayload = yield* events.current(row.event.sequence, "run.closed");
      assert.isTrue(Option.isNone(rowPayload));

      const scheduled = submission({ number: 43 });
      const scheduledId = RunId.make("scheduled");
      yield* store.recordAndClaim(
        Submission.make({ ...scheduled, subject: Option.none() }),
        scheduledId,
      );
      yield* store.cancel(scheduledId);
      yield* events.reconcile([{ ...first, run: Option.some(scheduledId) }]);
      const unlabelled = yield* events.after(ended.event.sequence, ["run.closed", "need.opened"]);
      assert.deepStrictEqual(
        unlabelled.map(({ event }) =>
          event._tag === "NeedClosed" ? undefined : [event._tag, event.itemKey, event.subject],
        ),
        [
          ["RunClosed", scheduled.itemKey, Option.none()],
          ["NeedOpened", scheduled.itemKey, Option.none()],
        ],
      );
    }).pipe(
      Effect.provide(
        Layer.merge(RunStore.layer, FactoryEvents.layer).pipe(
          Layer.provideMerge(localSqliteLayer(directory)),
          Layer.provide(undeclaredPools),
        ),
      ),
    ),
  ),
);
