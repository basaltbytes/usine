import { assert, describe, it } from "@effect/vitest";
import { AttemptId } from "@usine/core/attempt";
import { ItemKey } from "@usine/core/item";
import { GitHubLabelName } from "@usine/core/label";
import { RunId } from "@usine/core/run";
import { DateTime, Effect, Option } from "effect";

import { LoopLabelRecord, EffectApplications } from "../../src/effects/effects.ts";
import { lifecycleSubmission } from "../store/fixtures.ts";
import { type PersistenceAdapter, SeedLabelChange, withPersistence } from "./adapter.ts";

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
  state: "applied",
  failure: Option.none(),
});

export const loopLabelRecordsContract = (adapter: PersistenceAdapter) => {
  describe(`${adapter.name} EffectApplications contract`, () => {
    it.effect("returns an Item's changes from the cutoff on, oldest first, then by insertion", () =>
      withPersistence(
        adapter,
        Effect.gen(function* () {
          const records = yield* EffectApplications;
          const seed = yield* SeedLabelChange;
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
            state: "applying",
            at: DateTime.subtract(started.at, { seconds: 1 }),
          });
          yield* seed(later);
          yield* seed(started);
          yield* seed(asked);
          yield* seed(earlier);
          yield* seed(LoopLabelRecord.make({ ...started, itemKey: ItemKey.make("other-item") }));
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
          const records = yield* EffectApplications;
          const seed = yield* SeedLabelChange;
          const refusedLater = LoopLabelRecord.make({
            ...started,
            attemptId: AttemptId.make("attempt-2"),
            moment: "question",
            at: DateTime.add(started.at, { seconds: 5 }),
            state: "failed",
            failure: Option.some("Label not found"),
          });
          const refusedFirst = LoopLabelRecord.make({
            ...started,
            state: "failed",
            failure: Option.some("GitHub returned 502"),
          });
          const otherAttempt = LoopLabelRecord.make({
            ...refusedFirst,
            attemptId: AttemptId.make("attempt-3"),
          });
          yield* seed(refusedLater);
          yield* seed(started);
          yield* seed(refusedFirst);
          yield* seed(otherAttempt);
          const failed = yield* records.failed([
            AttemptId.make("attempt-1"),
            AttemptId.make("attempt-2"),
          ]);
          assert.deepStrictEqual(
            failed.map(({ attemptId, moment, failure }) => [attemptId, moment, failure]),
            [
              [refusedFirst.attemptId, "start", "GitHub returned 502"],
              [refusedLater.attemptId, "question", "Label not found"],
            ],
          );
          const second = yield* records.failed([AttemptId.make("attempt-2")]);
          assert.deepStrictEqual(second, failed.slice(1));
          const none = yield* records.failed([]);
          assert.deepStrictEqual(none, []);
        }),
      ),
    );
  });
};
