// @module-tag timing
import { assert, describe, it } from "@effect/vitest";
import { RequestPermissions } from "@usine/core/access";
import { cancelTurn, type Turn } from "@usine/core/conversation";
import { DateTime, Deferred, Effect, Fiber, Layer, Option, Ref, Schedule } from "effect";
import { TestClock } from "effect/testing";
import { Conversations } from "../../src/conversation/conversations.ts";
import type { PermissionStore } from "../../src/conversation/permissions/store.ts";
import { ConversationStore, ConversationStoreError } from "../../src/conversation/store.ts";
import {
  ada,
  as,
  conversations,
  grace,
  memoryStore,
  message,
  operator,
  request,
  until,
} from "./fixture.ts";
import { script } from "./harness.ts";

type Store = ConversationStore["Service"];

const asOperator = Effect.provideService(RequestPermissions, operator);
const states = (turns: ReadonlyArray<Turn>) => turns.map(({ state }) => state._tag);
const full = ConversationStoreError.make({
  operation: "store the turn",
  cause: new Error("The disk is full"),
});

/** `store`, with the methods that `change` replaces. */
const changing = (
  store: Layer.Layer<ConversationStore | PermissionStore>,
  change: (stored: Store) => Partial<Store>,
) =>
  Layer.effect(
    ConversationStore,
    Effect.map(ConversationStore, (stored) =>
      ConversationStore.of({ ...stored, ...change(stored) }),
    ),
  ).pipe(Layer.provideMerge(store));

/** `store`, whose writes that end a turn fail while `failures` is above zero, which each lowers. */
const refusingEnds = (
  store: Layer.Layer<ConversationStore | PermissionStore>,
  failures: Ref.Ref<number>,
  refused: Effect.Effect<unknown> = Effect.void,
) => {
  const guard = <A, E>(write: Effect.Effect<A, E>) =>
    Effect.gen(function* () {
      const left = yield* Ref.getAndUpdate(failures, (count) => Math.max(0, count - 1));
      if (left === 0) return yield* write;
      yield* refused;
      return yield* full;
    });
  return changing(store, (stored) => ({
    answer: (from, to, reply) => guard(stored.answer(from, to, reply)),
    transition: (from, to) =>
      to.state._tag === "Succeeded" || to.state._tag === "Failed" || to.state._tag === "Canceled"
        ? guard(stored.transition(from, to))
        : stored.transition(from, to),
  }));
};

/** Runs `effect` while the test clock advances, however late a retry starts to wait. */
const advancing = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.raceFirst(effect, Effect.forever(TestClock.adjust("1 second")));

describe("a conversation store that fails while a turn runs", () => {
  it.effect.each([
    { end: "answers", dies: false, expected: "Succeeded" },
    { end: "fails", dies: true, expected: "Failed" },
  ])(
    "stores the end of a turn that $end while the store fails for a moment",
    ({ dies, expected }) =>
      Effect.gen(function* () {
        const store = yield* memoryStore;
        const failures = yield* Ref.make(2);
        const { layer } = yield* conversations(refusingEnds(store, failures), {
          scripts: [{ ...script("kept"), dies }],
        });
        yield* Effect.gen(function* () {
          const service = yield* Conversations;
          const { conversation } = yield* service.start(request("Question"), as(ada));
          const { turns } = yield* service.read(conversation.id).pipe(
            Effect.repeat({
              until: ({ turns: [turn] }) =>
                turn?.state._tag === "Succeeded" || turn?.state._tag === "Failed",
              schedule: Schedule.spaced("1 second"),
            }),
            advancing,
          );
          assert.deepStrictEqual(states(turns), [expected]);
        }).pipe(asOperator, Effect.provide(layer));
      }).pipe(Effect.scoped),
  );

  it.effect("returns the store's error to a waiting cancel, and cancels the turn afterwards", () =>
    Effect.gen(function* () {
      const store = yield* memoryStore;
      const failures = yield* Ref.make(Number.POSITIVE_INFINITY);
      const refused = yield* Deferred.make<void>();
      const { layer } = yield* conversations(
        refusingEnds(store, failures, Deferred.succeed(refused, undefined)),
        { scripts: [script("lost")] },
      );
      yield* Effect.gen(function* () {
        const service = yield* Conversations;
        const { conversation, turns } = yield* service.start(request("Question"), as(ada));
        const [turn] = turns;
        if (turn === undefined) return assert.fail("The conversation has no turn");
        yield* Deferred.await(refused);
        const waiting = yield* service
          .cancel(conversation.id, turn.id, grace.login)
          .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
        const error = yield* Fiber.join(waiting).pipe(advancing);
        assert.strictEqual(error._tag, "ConversationStoreError");

        yield* Ref.set(failures, 0);
        const canceled = yield* service.cancel(conversation.id, turn.id, grace.login);
        assert.strictEqual(canceled.state._tag, "Canceled");
      }).pipe(asOperator, Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  it.live("ends a session whose events can't be stored, before it answers", () =>
    Effect.gen(function* () {
      const store = yield* memoryStore;
      const never = yield* Deferred.make<void>();
      const { layer } = yield* conversations(
        changing(store, () => ({ append: () => Effect.fail(full) })),
        { scripts: [script("never sent", Option.some(never)), script("unused")] },
      );
      yield* Effect.gen(function* () {
        const service = yield* Conversations;
        const { conversation } = yield* service.start(request("Question"), as(ada));
        const { turns } = yield* until(conversation.id, ([turn]) => turn?.state._tag === "Failed");
        const state = turns[0]?.state;
        assert.strictEqual(
          state?._tag === "Failed" && state.failure._tag === "TurnError"
            ? state.failure.message
            : state?._tag,
          "usine couldn't store the turn's events.",
        );
      }).pipe(asOperator, Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  it.live("runs the next queued turn when a turn is canceled just before it starts", () =>
    Effect.gen(function* () {
      const store = yield* memoryStore;
      const gate = yield* Deferred.make<void>();
      const { layer, observed } = yield* conversations(
        changing(store, (stored) => ({
          transition: (from, to) =>
            Effect.gen(function* () {
              if (from.message === 2 && to.state._tag === "Running") {
                const at = yield* DateTime.now;
                yield* stored.transition(from, cancelTurn(from, at, grace.login, Option.none()));
              }
              return yield* stored.transition(from, to);
            }),
        })),
        { scripts: [script("first", Option.some(gate)), script("third")] },
      );
      yield* Effect.gen(function* () {
        const service = yield* Conversations;
        const { conversation } = yield* service.start(request("First"), as(ada));
        yield* until(conversation.id, ([turn]) => turn?.state._tag === "Running");
        yield* service.post(conversation.id, message("Second"), as(ada));
        yield* service.post(conversation.id, message("Third"), as(ada));
        yield* Deferred.succeed(gate, undefined);
        const { turns } = yield* until(
          conversation.id,
          (all) => all[2]?.state._tag === "Succeeded",
        );
        assert.deepStrictEqual(states(turns), ["Succeeded", "Canceled", "Succeeded"]);
        assert.lengthOf(observed, 2, "the canceled turn opens no session");
      }).pipe(asOperator, Effect.provide(layer));
    }).pipe(Effect.scoped),
  );
});
