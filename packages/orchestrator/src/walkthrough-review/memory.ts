import { jsonKey } from "@usine/core/json-key";
import { Effect, Layer, Option, Ref } from "effect";
import { type WalkthroughReviewKey, WalkthroughReviewStore } from "./store.ts";
import type { WalkthroughReviewState } from "@usine/api/operator";

/** Provides an empty walkthrough review store in memory. Each layer build has its own state. */
export const memoryWalkthroughReviewStoreLayer = Layer.effect(
  WalkthroughReviewStore,
  Effect.gen(function* () {
    const states = yield* Ref.make<ReadonlyMap<string, WalkthroughReviewState>>(new Map());
    const keyOf = ({ member, runId, output }: WalkthroughReviewKey) =>
      jsonKey([member, runId, output]);
    return WalkthroughReviewStore.of({
      read: Effect.fn("WalkthroughReviewStore.read")(function* (key) {
        yield* Effect.annotateCurrentSpan({ runId: key.runId, output: key.output });
        return Option.fromUndefinedOr((yield* Ref.get(states)).get(keyOf(key)));
      }),
      write: Effect.fn("WalkthroughReviewStore.write")(function* (key, state) {
        yield* Effect.annotateCurrentSpan({ runId: key.runId, output: key.output });
        yield* Ref.update(states, (current) => new Map(current).set(keyOf(key), state));
      }),
    });
  }),
);
