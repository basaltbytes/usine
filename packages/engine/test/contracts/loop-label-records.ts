import { assert, describe, it } from "@effect/vitest";
import { AttemptId } from "@usine/core/attempt";
import { ItemKey } from "@usine/core/item";
import { GitHubLabelName } from "@usine/core/label";
import { RunId } from "@usine/core/run";
import { DateTime, Effect, Option } from "effect";

import { LoopLabelRecord, LoopLabelRecords } from "../../src/loop-labels/loop-labels.ts";
import { lifecycleSubmission } from "../store/fixtures.ts";
import { type PersistenceAdapter, withPersistence } from "./adapter.ts";

const label = GitHubLabelName.make;

const started = LoopLabelRecord.make({
  runId: RunId.make("run-1"),
  attemptId: AttemptId.make("attempt-1"),
  loop: lifecycleSubmission.loop,
  repository: lifecycleSubmission.repository,
  itemKey: lifecycleSubmission.itemKey,
  moment: "start",
  at: lifecycleSubmission.event.receivedAt,
  added: [label("agent-in-progress")],
  removed: [label("ready-for-agent")],
  failure: Option.none(),
});

export const loopLabelRecordsContract = (adapter: PersistenceAdapter) => {
  describe(`${adapter.name} LoopLabelRecords contract`, () => {
    it.effect("returns an Item's changes from the cutoff on, oldest first, then by insertion", () =>
      withPersistence(
        adapter,
        Effect.gen(function* () {
          const records = yield* LoopLabelRecords;
          const asked = LoopLabelRecord.make({
            ...started,
            moment: "question",
            added: [label("ready-for-agent")],
            removed: [],
          });
          const later = LoopLabelRecord.make({
            ...started,
            attemptId: AttemptId.make("attempt-2"),
            at: DateTime.add(started.at, { seconds: 5 }),
          });
          const earlier = LoopLabelRecord.make({
            ...started,
            at: DateTime.subtract(started.at, { seconds: 1 }),
          });
          yield* records.record(later);
          yield* records.record(started);
          yield* records.record(asked);
          yield* records.record(earlier);
          yield* records.record(
            LoopLabelRecord.make({ ...started, itemKey: ItemKey.make("other-item") }),
          );
          const fromStart = yield* records.onItem(started.itemKey, started.at);
          assert.deepStrictEqual(fromStart, [started, asked, later]);
          const fromEarlier = yield* records.onItem(started.itemKey, earlier.at);
          assert.deepStrictEqual(fromEarlier, [earlier, started, asked, later]);
          const afterAll = yield* records.onItem(
            started.itemKey,
            DateTime.add(later.at, { milliseconds: 1 }),
          );
          assert.deepStrictEqual(afterAll, []);
        }),
      ),
    );

    it.effect("returns the refused changes of the given Attempts, oldest first", () =>
      withPersistence(
        adapter,
        Effect.gen(function* () {
          const records = yield* LoopLabelRecords;
          const refusedLater = LoopLabelRecord.make({
            ...started,
            attemptId: AttemptId.make("attempt-2"),
            moment: "question",
            at: DateTime.add(started.at, { seconds: 5 }),
            failure: Option.some("Label not found"),
          });
          const refusedFirst = LoopLabelRecord.make({
            ...started,
            failure: Option.some("GitHub returned 502"),
          });
          const otherAttempt = LoopLabelRecord.make({
            ...refusedFirst,
            attemptId: AttemptId.make("attempt-3"),
          });
          yield* records.record(refusedLater);
          yield* records.record(started);
          yield* records.record(refusedFirst);
          yield* records.record(otherAttempt);
          const failed = yield* records.failed([
            AttemptId.make("attempt-1"),
            AttemptId.make("attempt-2"),
          ]);
          assert.deepStrictEqual(failed, [refusedFirst, refusedLater]);
          const second = yield* records.failed([AttemptId.make("attempt-2")]);
          assert.deepStrictEqual(second, [refusedLater]);
          const none = yield* records.failed([]);
          assert.deepStrictEqual(none, []);
        }),
      ),
    );
  });
};
