import { assert, it } from "@effect/vitest";
import { AttentionRevision } from "@usine/core/attention";
import {
  FactoryDepth,
  NeedId,
  NeedKind,
  FactoryEvent,
  FactoryEventSequence,
  type FactoryEventCursor,
} from "@usine/core/factory-event";
import { PluginName } from "@usine/core/plugin";
import { PluginError } from "@usine/plugin";
import { DateTime, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { listen, listenerKey } from "../../src/factory/listener.ts";
import { SourceFailures } from "../../src/plugins/source/failures.ts";
import { memoryCursorStore } from "../support/polling.ts";

const plugin = PluginName.make("metrics");
const row = (sequence: number, baseline = false) => ({
  event: FactoryEvent.NeedClosed({
    sequence: FactoryEventSequence.make(sequence),
    depth: FactoryDepth.make(3),
    recordedAt: DateTime.makeUnsafe(0),
    id: NeedId.make("failure"),
    revision: AttentionRevision.make(String(sequence)),
    kind: NeedKind.make("RunFailureNeed"),
  }),
  kind: "need.closed" as const,
  baseline,
  payload: {},
});
const outbox = {
  latest: Effect.succeed(FactoryEventSequence.make(1)),
  after: (sequence: FactoryEventCursor) =>
    Effect.succeed(
      [row(1), row(2, true), row(3), row(4)].filter(({ event }) => event.sequence > sequence),
    ),
};

it.effect(
  "starts at the tail, skips baseline rows and acknowledges retries in order across restarts",
  () =>
    Effect.gen(function* () {
      const { store, stored } = memoryCursorStore();
      const seen: number[] = [];
      const failures = yield* SourceFailures;
      const run = listen(outbox, store, failures, plugin, ["need.closed"], {
        handle: ({ sequence }) => {
          seen.push(sequence);
          return seen.length < 3
            ? Effect.fail(PluginError.make({ message: "try again" }))
            : Effect.void;
        },
      });
      const first = yield* Effect.forkScoped(run, { startImmediately: true });
      yield* TestClock.adjust("5 seconds");
      assert.deepStrictEqual(seen, [3, 3]);
      assert.strictEqual(stored.get(listenerKey(plugin)), 2);
      yield* TestClock.adjust("1 second");
      assert.deepStrictEqual(seen, [3, 3, 3, 4]);
      yield* Fiber.interrupt(first);
      yield* Effect.forkScoped(run, { startImmediately: true });
      yield* TestClock.adjust("1 second");
      assert.deepStrictEqual(seen, [3, 3, 3, 4]);
      assert.strictEqual(stored.get(listenerKey(plugin)), 4);
    }).pipe(Effect.provide(SourceFailures.layer)),
);

it.effect("bounds a stalled handler and reports the skipped sequence after six attempts", () =>
  Effect.gen(function* () {
    const { store, stored } = memoryCursorStore();
    const failures = yield* SourceFailures;
    const seen: number[] = [];
    const running = yield* Effect.forkScoped(
      listen(outbox, store, failures, plugin, ["need.closed"], {
        handle: ({ sequence }) => {
          seen.push(sequence);
          return sequence === 3 ? Effect.never : Effect.void;
        },
      }),
    );
    yield* TestClock.adjust("30 seconds");
    assert.deepStrictEqual(seen, [3]);
    yield* TestClock.adjust("1 second");
    assert.deepStrictEqual(seen, [3, 3]);
    yield* TestClock.adjust("905 seconds");
    assert.deepStrictEqual(seen, [3, 3, 3, 3, 3, 3, 4]);
    assert.strictEqual(stored.get(listenerKey(plugin)), 4);
    const reported = yield* failures.current;
    assert.strictEqual(reported.length, 1);
    assert.strictEqual(reported[0]?.failure.code, "plugin.factory_event_skipped");
    assert.strictEqual(reported[0]?.failure.data.sequence, 3);
    yield* Fiber.interrupt(running);
    const skipped = {
      ...outbox,
      after: (sequence: FactoryEventCursor) =>
        Effect.succeed([row(5), row(6)].filter(({ event }) => event.sequence > sequence)),
    };
    yield* Effect.forkScoped(
      listen(skipped, store, failures, plugin, ["need.closed"], {
        handle: () => Effect.fail(PluginError.make({ message: "failed" })),
      }),
    );
    yield* TestClock.adjust("1512 seconds");
    const latest = yield* failures.current;
    assert.deepStrictEqual(
      latest.map(({ failure }) => failure.data.sequence),
      [6],
    );
  }).pipe(Effect.provide(SourceFailures.layer)),
);
