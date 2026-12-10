import { assert, describe, it } from "@effect/vitest";
import { localActor, OperatorLogin } from "@usine/core/operator";
import { RunId } from "@usine/core/run";
import { StepOutputName } from "@usine/core/step/output";
import { Effect, type Layer, Option, type Scope } from "effect";
import {
  WalkthroughReviewKey,
  WalkthroughReviewStore,
} from "../../src/walkthrough-review/store.ts";
import type { WalkthroughReviewState } from "../../src/walkthrough-review/model.ts";

export interface StoreFixture {
  /** Opens the same store in a fresh scope, preserving committed records. */
  readonly open: Layer.Layer<WalkthroughReviewStore>;
}

export interface StoreAdapter {
  readonly name: string;
  /** Allocates isolated storage and removes it after the test. */
  readonly fixture: Effect.Effect<StoreFixture, never, Scope.Scope>;
}

const ada = OperatorLogin.make("ada");
const grace = OperatorLogin.make("grace");
const runId = RunId.make("run-1");
const walkthrough = StepOutputName.make("walkthrough");

const keyOf = (
  member: WalkthroughReviewKey["member"],
  output = walkthrough,
  run = runId,
): WalkthroughReviewKey => WalkthroughReviewKey.make({ member, runId: run, output });

const stateOf = (sections: ReadonlyArray<string>): WalkthroughReviewState => ({
  version: 1,
  walkthrough: "docs/walkthrough.md",
  pr: 42,
  stamp: "a".repeat(40),
  sections: Object.fromEntries(
    sections.map((id) => [id, { hash: `hash-${id}`, at: "2026-12-06T10:00:00.000Z" }]),
  ),
  files: {
    [`${sections[0] ?? "intro"}//src/index.ts`]: { hash: "file", at: "2026-12-06T10:01:00Z" },
  },
});

/** The behavior that every walkthrough review store adapter must have. */
export const walkthroughReviewStoreContract = (adapter: StoreAdapter) =>
  describe(`WalkthroughReviewStore: ${adapter.name}`, () => {
    const withStore = <A, E>(
      use: (store: WalkthroughReviewStore["Service"], fixture: StoreFixture) => Effect.Effect<A, E>,
    ) =>
      Effect.gen(function* () {
        const fixture = yield* adapter.fixture;
        return yield* Effect.service(WalkthroughReviewStore).pipe(
          Effect.flatMap((store) => use(store, fixture)),
          Effect.provide(fixture.open),
        );
      }).pipe(Effect.scoped);

    it.effect("reads no marks before a member saves any", () =>
      withStore((store) =>
        Effect.gen(function* () {
          const read = yield* store.read(keyOf(ada));
          assert.deepStrictEqual(read, Option.none());
        }),
      ),
    );

    it.effect("reads the marks a member saved after a reopen, and replaces them on a save", () =>
      withStore((store, fixture) =>
        Effect.gen(function* () {
          yield* store.write(keyOf(ada), stateOf(["intro"]));
          const replaced = stateOf(["intro", "design"]);
          yield* store.write(keyOf(ada), replaced);
          yield* Effect.gen(function* () {
            const reopened = yield* WalkthroughReviewStore;
            const read = yield* reopened.read(keyOf(ada));
            assert.deepStrictEqual(read, Option.some(replaced));
          }).pipe(Effect.provide(fixture.open));
        }),
      ),
    );

    it.effect("keeps each member's marks on each output apart", () =>
      withStore((store) =>
        Effect.gen(function* () {
          const adas = stateOf(["intro"]);
          const graces = stateOf(["design"]);
          const local = stateOf(["tests"]);
          yield* store.write(keyOf(ada), adas);
          yield* store.write(keyOf(grace), graces);
          yield* store.write(keyOf(localActor), local);
          const reads = yield* Effect.forEach(
            [
              keyOf(ada),
              keyOf(grace),
              keyOf(localActor),
              keyOf(ada, StepOutputName.make("other")),
              keyOf(ada, walkthrough, RunId.make("run-2")),
            ],
            store.read,
          );
          assert.deepStrictEqual(reads, [
            Option.some(adas),
            Option.some(graces),
            Option.some(local),
            Option.none(),
            Option.none(),
          ]);
        }),
      ),
    );
  });
