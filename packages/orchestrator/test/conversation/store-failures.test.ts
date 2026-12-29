// @module-tag timing
import { assert, describe, it } from "@effect/vitest";
import { SupervisorUnavailable } from "@usine/agents/supervisor";
import { RequestPermissions } from "@usine/core/access";
import { cancelTurn, type Turn } from "@usine/core/conversation";
import { Clock, DateTime, Deferred, Effect, Fiber, Layer, Option, Ref } from "effect";
import { TestClock } from "effect/testing";
import { Conversations } from "../../src/conversation/conversations.ts";
import type { PermissionStore } from "../../src/conversation/permissions/store.ts";
import {
  ConversationStore,
  ConversationStoreError,
  TurnConflict,
} from "../../src/conversation/store.ts";
import {
  ada,
  as,
  conversations,
  grace,
  holdingReads,
  memoryStore,
  message,
  operator,
  request,
  staleRead,
  until,
} from "./fixture.ts";
import { available, script, seat } from "./harness.ts";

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

type EndWrite = "answer" | "transition";

/** `store`, whose writes that end a turn run `guard` first, which can refuse them. */
const guardingEnds = (
  store: Layer.Layer<ConversationStore | PermissionStore>,
  guard: (
    write: EndWrite,
    turn: Turn,
  ) => Effect.Effect<void, ConversationStoreError | TurnConflict>,
) =>
  changing(store, (stored) => ({
    answer: (from, to, reply) =>
      Effect.andThen(guard("answer", from), stored.answer(from, to, reply)),
    transition: (from, to) =>
      to.state._tag === "Succeeded" || to.state._tag === "Failed" || to.state._tag === "Canceled"
        ? Effect.andThen(guard("transition", from), stored.transition(from, to))
        : stored.transition(from, to),
  }));

/** Records when each guarded write runs, and completes `first` at the first one. */
const recordingEnds = Effect.gen(function* () {
  const writes = yield* Ref.make<ReadonlyArray<readonly [EndWrite, number]>>([]);
  const first = yield* Deferred.make<void>();
  return {
    writes: Ref.get(writes),
    first: Deferred.await(first),
    record: (write: EndWrite) =>
      Effect.gen(function* () {
        const at = yield* Clock.currentTimeMillis;
        yield* Ref.update(writes, (all) => [...all, [write, at] as const]);
        yield* Deferred.succeed(first, undefined);
        return at;
      }),
  };
});

const failureMessage = (turn: Turn | undefined) =>
  turn?.state._tag === "Failed" && turn.state.failure._tag === "TurnError"
    ? turn.state.failure.message
    : turn?.state._tag;

const eventsLost = "usine couldn't store the turn's events.";

describe("a conversation store that fails while a turn runs", () => {
  it.effect.each([
    { end: "answers", dies: false, write: "answer" as const, expected: "Succeeded" },
    { end: "fails", dies: true, write: "transition" as const, expected: "Failed" },
  ])(
    "stores the end of a turn that $end once the store's lock clears before the last retry",
    ({ dies, write, expected }) =>
      Effect.gen(function* () {
        const store = yield* memoryStore;
        const { writes, first, record } = yield* recordingEnds;
        const { layer } = yield* conversations(
          guardingEnds(store, (kind) =>
            Effect.flatMap(record(kind), (at) => (at < 2500 ? full : Effect.void)),
          ),
          { scripts: [{ ...script("kept"), dies }] },
        );
        yield* Effect.gen(function* () {
          const service = yield* Conversations;
          const { conversation } = yield* service.start(request("Question"), as(ada));
          yield* first;
          yield* TestClock.adjust("1 minute");
          const { turns } = yield* service.read(conversation.id);
          assert.deepStrictEqual(states(turns), [expected]);
          const tried = yield* writes;
          assert.deepStrictEqual(
            tried,
            [0, 1000, 2000, 3000].map((at) => [write, at]),
          );
        }).pipe(asOperator, Effect.provide(layer));
      }).pipe(Effect.scoped),
  );

  it.effect.each([
    {
      policy: "stops after three retries when the store keeps failing",
      refusal: () => Effect.fail(full),
      times: [0, 1000, 2000, 3000],
    },
    {
      policy: "doesn't retry when the stored turn changed",
      refusal: ({ id }: Turn) => Effect.fail(TurnConflict.make({ turn: id, expected: "Running" })),
      times: [0],
    },
  ])("$policy", ({ refusal, times }) =>
    Effect.gen(function* () {
      const store = yield* memoryStore;
      const { writes, first, record } = yield* recordingEnds;
      const { layer } = yield* conversations(
        guardingEnds(store, (kind, turn) =>
          Effect.gen(function* () {
            yield* record(kind);
            return yield* refusal(turn);
          }),
        ),
        { scripts: [script("lost")] },
      );
      yield* Effect.gen(function* () {
        const service = yield* Conversations;
        const { conversation } = yield* service.start(request("Question"), as(ada));
        yield* first;
        yield* TestClock.adjust("1 minute");
        const tried = yield* writes;
        assert.deepStrictEqual(
          tried,
          times.map((at) => ["answer", at]),
        );
        const { turns } = yield* service.read(conversation.id);
        assert.deepStrictEqual(states(turns), ["Running"]);
      }).pipe(asOperator, Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  it.effect("tries again to store that a running turn was canceled", () =>
    Effect.gen(function* () {
      const store = yield* memoryStore;
      const never = yield* Deferred.make<void>();
      const opened = yield* Deferred.make<void>();
      const { writes, first, record } = yield* recordingEnds;
      const { layer } = yield* conversations(
        guardingEnds(store, (kind) =>
          Effect.flatMap(record(kind), (at) => (at < 2500 ? full : Effect.void)),
        ),
        {
          scripts: [script("never sent", Option.some(never))],
          sandbox: {
            ...available,
            open: () => Effect.as(Deferred.succeed(opened, undefined), seat),
          },
        },
      );
      yield* Effect.gen(function* () {
        const service = yield* Conversations;
        const { conversation, turns } = yield* service.start(request("Question"), as(ada));
        const [turn] = turns;
        if (turn === undefined) return assert.fail("The conversation has no turn");
        yield* Deferred.await(opened);
        const waiting = yield* service
          .cancel(conversation.id, turn.id, grace.login)
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* first;
        yield* TestClock.adjust("1 minute");
        const canceled = yield* Fiber.join(waiting);
        assert.strictEqual(canceled.state._tag, "Canceled");
        const tried = yield* writes;
        assert.deepStrictEqual(
          tried,
          [0, 1000, 2000, 3000].map((at) => ["transition", at]),
        );
      }).pipe(asOperator, Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  it.effect("ends a turn as canceled when a member cancels it between two tries", () =>
    Effect.gen(function* () {
      const store = yield* memoryStore;
      const { writes, first, record } = yield* recordingEnds;
      const { layer } = yield* conversations(
        guardingEnds(store, (kind) =>
          Effect.flatMap(record(kind), (at) => (at < 1000 ? full : Effect.void)),
        ),
        { scripts: [script("too late")] },
      );
      yield* Effect.gen(function* () {
        const service = yield* Conversations;
        const { conversation, turns } = yield* service.start(request("Question"), as(ada));
        const [turn] = turns;
        if (turn === undefined) return assert.fail("The conversation has no turn");
        yield* first;
        const waiting = yield* service
          .cancel(conversation.id, turn.id, grace.login)
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* TestClock.adjust("1 minute");
        const canceled = yield* Fiber.join(waiting);
        assert.strictEqual(canceled.state._tag, "Canceled");
        const tried = yield* writes;
        assert.deepStrictEqual(tried, [
          ["answer", 0],
          ["answer", 1000],
        ]);
        const { messages } = yield* service.read(conversation.id);
        assert.deepStrictEqual(
          messages.map(({ role }) => role),
          ["member"],
          "the canceled turn stores no reply",
        );
      }).pipe(asOperator, Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    {
      outcome: "cancels the turn itself for a waiting cancel when only the answer can't be stored",
      refused: ["answer"],
      expected: "Canceled",
    },
    {
      outcome: "returns the store's error to a waiting cancel when no end can be stored",
      refused: ["answer", "transition"],
      expected: "ConversationStoreError",
    },
  ])("$outcome", ({ refused, expected }) =>
    Effect.gen(function* () {
      const store = yield* memoryStore;
      const refusing = yield* Ref.make<ReadonlyArray<string>>(refused);
      const { writes, first, record } = yield* recordingEnds;
      const { layer } = yield* conversations(
        guardingEnds(store, (kind) =>
          Effect.gen(function* () {
            yield* record(kind);
            if ((yield* Ref.get(refusing)).includes(kind)) return yield* full;
          }),
        ),
        { scripts: [script("lost")] },
      );
      yield* Effect.gen(function* () {
        const service = yield* Conversations;
        const { conversation, turns } = yield* service.start(request("Question"), as(ada));
        const [turn] = turns;
        if (turn === undefined) return assert.fail("The conversation has no turn");
        yield* first;
        const waiting = yield* service
          .cancel(conversation.id, turn.id, grace.login)
          .pipe(
            Effect.match({ onFailure: ({ _tag }) => _tag, onSuccess: ({ state }) => state._tag }),
            Effect.forkChild({ startImmediately: true }),
          );
        yield* TestClock.adjust("1 minute");
        const outcome = yield* Fiber.join(waiting);
        assert.strictEqual(outcome, expected);
        const tried = yield* writes;
        assert.deepStrictEqual(
          tried.map(([kind]) => kind),
          ["answer", "answer", "answer", "answer", "transition"],
          "the worker tries the answer, and then the cancel tries its own write once",
        );

        yield* Ref.set(refusing, []);
        const canceled = yield* service.cancel(conversation.id, turn.id, grace.login);
        assert.strictEqual(canceled.state._tag, "Canceled");
      }).pipe(asOperator, Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    { when: "before the end of the turn ahead can't be stored", early: true },
    { when: "while the end of the turn ahead is retried", early: false },
  ])("runs the turn ahead again before a turn that a member posts $when", ({ early }) =>
    Effect.gen(function* () {
      const store = yield* memoryStore;
      const gate = yield* Deferred.make<void>();
      const { writes, first, record } = yield* recordingEnds;
      const { layer } = yield* conversations(
        // The outage outlasts the last retry.
        guardingEnds(store, (kind) =>
          Effect.gen(function* () {
            yield* record(kind);
            if ((yield* writes).length <= 4) return yield* full;
          }),
        ),
        { scripts: [script("lost", Option.some(gate)), script("first"), script("second")] },
      );
      yield* Effect.gen(function* () {
        const service = yield* Conversations;
        const { conversation } = yield* service.start(request("First"), as(ada));
        if (early) {
          yield* TestClock.withLive(
            until(conversation.id, ([turn]) => turn?.state._tag === "Running"),
          );
          yield* service.post(conversation.id, message("Second"), as(ada));
        }
        yield* Deferred.succeed(gate, undefined);
        yield* first;
        yield* TestClock.adjust("500 millis");
        if (!early) yield* service.post(conversation.id, message("Second"), as(ada));
        yield* TestClock.adjust("1 minute");
        const { turns, messages } = yield* service.read(conversation.id);
        assert.deepStrictEqual(states(turns), ["Succeeded", "Succeeded"]);
        assert.deepStrictEqual<ReadonlyArray<unknown>>(
          messages.map(({ body }) => body),
          ["First", "Second", "first", "second"],
        );
      }).pipe(asOperator, Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  it.effect("keeps the turns in order across a restart when an answer can't be stored", () =>
    Effect.gen(function* () {
      const store = yield* memoryStore;
      const { first, record } = yield* recordingEnds;
      const before = yield* conversations(
        guardingEnds(store, (kind, turn) =>
          Effect.andThen(
            record(kind),
            kind === "answer" && turn.message === 1 ? full : Effect.void,
          ),
        ),
        { scripts: [script("lost"), script("lost again"), script("must not start")] },
      );
      const id = yield* Effect.gen(function* () {
        const service = yield* Conversations;
        const { conversation } = yield* service.start(request("First"), as(ada));
        yield* first;
        yield* service.post(conversation.id, message("Second"), as(ada));
        yield* TestClock.adjust("1 minute");
        const { turns } = yield* service.read(conversation.id);
        assert.deepStrictEqual(states(turns), ["Running", "Queued"]);
        return conversation.id;
      }).pipe(asOperator, Effect.scoped, Effect.provide(before.layer));
      assert.lengthOf(before.starts, 2, "only the first turn runs, and runs again once");

      const after = yield* conversations(store, { scripts: [script("first"), script("second")] });
      yield* Effect.gen(function* () {
        const { messages } = yield* TestClock.withLive(
          until(id, (turns) => turns[1]?.state._tag === "Succeeded"),
        );
        assert.deepStrictEqual<ReadonlyArray<unknown>>(
          messages.map(({ body }) => body),
          ["First", "Second", "first", "second"],
        );
      }).pipe(asOperator, Effect.provide(after.layer));
    }).pipe(Effect.scoped),
  );

  it.effect("runs the turns that a store outage left queued once the stuck turn is canceled", () =>
    Effect.gen(function* () {
      const store = yield* memoryStore;
      const down = yield* Ref.make(false);
      const { first, record } = yield* recordingEnds;
      const refusing = Effect.flatMap(Ref.get(down), (is) => (is ? full : Effect.void));
      const { layer } = yield* conversations(
        changing(store, (stored) => ({
          answer: (from, to, reply) =>
            Effect.gen(function* () {
              if (from.message === 1) yield* Ref.set(down, true);
              yield* record("answer");
              yield* refusing;
              return yield* stored.answer(from, to, reply);
            }),
          transition: (from, to) => Effect.andThen(refusing, stored.transition(from, to)),
        })),
        { scripts: [script("lost"), script("second")] },
      );
      yield* Effect.gen(function* () {
        const service = yield* Conversations;
        const { conversation, turns } = yield* service.start(request("First"), as(ada));
        const [turn] = turns;
        if (turn === undefined) return assert.fail("The conversation has no turn");
        yield* first;
        yield* service.post(conversation.id, message("Second"), as(ada));
        yield* TestClock.adjust("1 minute");
        const stuck = yield* service.read(conversation.id);
        assert.deepStrictEqual(states(stuck.turns), ["Running", "Queued"]);

        yield* Ref.set(down, false);
        yield* service.cancel(conversation.id, turn.id, grace.login);
        yield* TestClock.adjust("1 minute");
        const after = yield* service.read(conversation.id);
        assert.deepStrictEqual(states(after.turns), ["Canceled", "Succeeded"]);
      }).pipe(asOperator, Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    // Catches a Stop that stores the canceled end while the recovered run goes on.
    { worker: "no worker", idle: true },
    // Catches a Stop that waits for the recovered run, which its refused cancellation never stops.
    { worker: "the new worker", idle: false },
  ])("stops a turn's second run when the Stop read its first and found $worker", ({ idle }) =>
    Effect.gen(function* () {
      const store = yield* memoryStore;
      const never = yield* Deferred.make<void>();
      const earlier = yield* staleRead(2);
      const reopened = yield* Deferred.make<void>();
      const live = yield* Ref.make(0);
      const opened = yield* Ref.make(0);
      const { writes, first, record } = yield* recordingEnds;
      const refusing = yield* Ref.make(true);
      const holding = yield* Ref.make(false);
      const guarded = guardingEnds(store, (kind) =>
        Effect.gen(function* () {
          yield* record(kind);
          if (yield* Ref.get(refusing)) return yield* full;
        }),
      );
      const { layer } = yield* conversations(
        Layer.effect(
          ConversationStore,
          Effect.map(ConversationStore, (stored) =>
            ConversationStore.of({
              ...stored,
              // Holds the usage scan of the Stop, and no later one.
              events: (...page) =>
                Effect.gen(function* () {
                  if (yield* Ref.getAndSet(holding, false)) {
                    yield* Deferred.succeed(earlier.reached, undefined);
                    yield* Deferred.await(earlier.release);
                  }
                  return yield* stored.events(...page);
                }),
            }),
          ),
        ).pipe(Layer.provideMerge(holdingReads(guarded))),
        {
          scripts: [script("lost"), script("never sent", Option.some(never)), script("second")],
          sandbox: {
            ...available,
            open: () =>
              Effect.acquireRelease(
                Effect.gen(function* () {
                  yield* Ref.update(live, (count) => count + 1);
                  const count = yield* Ref.updateAndGet(opened, (all) => all + 1);
                  if (count === 2) yield* Deferred.succeed(reopened, undefined);
                  return seat;
                }),
                () => Ref.update(live, (count) => count - 1),
              ),
          },
        },
      );
      yield* Effect.gen(function* () {
        const service = yield* Conversations;
        const { conversation, turns } = yield* service.start(request("First"), as(ada));
        const [turn] = turns;
        if (turn === undefined) return assert.fail("The conversation has no turn");
        yield* first;
        yield* TestClock.adjust("1 minute");
        const tried = yield* writes;
        assert.lengthOf(tried, 4, "no worker runs the turn any more");
        yield* Ref.set(refusing, false);
        yield* Ref.set(holding, idle);
        const stop = service.cancel(conversation.id, turn.id, grace.login);
        const canceling = yield* (idle ? stop : earlier.during(stop)).pipe(
          Effect.andThen((canceled) =>
            Effect.all({
              canceled: Effect.succeed(canceled),
              live: Ref.get(live),
              opened: Ref.get(opened),
            }),
          ),
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Deferred.await(earlier.reached);
        yield* service.post(conversation.id, message("Second"), as(ada));
        yield* Deferred.await(reopened);
        yield* Deferred.succeed(earlier.release, undefined);
        const stopped = yield* Fiber.join(canceling).pipe(
          Effect.timeout("10 seconds"),
          TestClock.withLive,
        );
        assert.strictEqual(stopped.canceled.state._tag, "Canceled");
        assert.isAtMost(stopped.live, stopped.opened - 2, "the second run ended its session");
        const after = yield* TestClock.withLive(
          until(conversation.id, (all) => all[1]?.state._tag === "Succeeded"),
        );
        assert.deepStrictEqual(states(after.turns), ["Canceled", "Succeeded"]);
      }).pipe(asOperator, Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  // Catches a Stop that goes on before the run that it stopped has ended: it would cancel the run
  // again, and return the store's error although the first cancellation holds.
  it.effect("waits for the end of the run that it stopped, and cancels the run once", () =>
    Effect.gen(function* () {
      const store = yield* memoryStore;
      const never = yield* Deferred.make<void>();
      const ending = yield* Deferred.make<void>();
      const end = yield* Deferred.make<void>();
      const canceled = yield* Ref.make(false);
      const { layer } = yield* conversations(
        changing(store, (stored) => ({
          cancel: (turn, by) =>
            Effect.flatMap(Ref.getAndSet(canceled, true), (again) =>
              again ? full : stored.cancel(turn, by),
            ),
          transition: (from, to) =>
            to.state._tag !== "Canceled"
              ? stored.transition(from, to)
              : Deferred.succeed(ending, undefined).pipe(
                  Effect.andThen(Deferred.await(end)),
                  Effect.andThen(stored.transition(from, to)),
                ),
        })),
        { scripts: [script("never sent", Option.some(never))] },
      );
      yield* Effect.gen(function* () {
        const service = yield* Conversations;
        const { conversation, turns } = yield* service.start(request("Question"), as(ada));
        const [turn] = turns;
        if (turn === undefined) return assert.fail("The conversation has no turn");
        yield* TestClock.withLive(
          until(conversation.id, ([first]) => first?.state._tag === "Running"),
        );
        const stopping = yield* service
          .cancel(conversation.id, turn.id, grace.login)
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(ending);
        yield* Deferred.succeed(end, undefined);
        const stopped = yield* Fiber.join(stopping);
        assert.strictEqual(stopped.state._tag, "Canceled");
      }).pipe(asOperator, Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  it.live("ends a session that waits to offer an event when its events can't be stored", () =>
    Effect.gen(function* () {
      const store = yield* memoryStore;
      const never = yield* Deferred.make<void>();
      const released = yield* Deferred.make<void>();
      const { layer } = yield* conversations(
        changing(store, () => ({ append: () => Effect.fail(full) })),
        {
          scripts: [
            {
              ...script("never sent", Option.some(never)),
              // More events than wait to be stored.
              events: Array.from({ length: 180 }, (_, index) => `Step ${index}`),
            },
          ],
          sandbox: {
            ...available,
            open: () =>
              Effect.acquireRelease(Effect.succeed(seat), () =>
                Deferred.succeed(released, undefined),
              ),
          },
        },
      );
      yield* Effect.gen(function* () {
        const service = yield* Conversations;
        const { conversation } = yield* service.start(request("Question"), as(ada));
        const { turns } = yield* until(conversation.id, ([turn]) => turn?.state._tag === "Failed");
        const ended = yield* Deferred.isDone(released);
        assert.isTrue(ended, "the session ended before its turn");
        assert.strictEqual(failureMessage(turns[0]), eventsLost);
      }).pipe(asOperator, Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  it.live("fails an answered turn whose last events can't be stored", () =>
    Effect.gen(function* () {
      const store = yield* memoryStore;
      const answered = yield* Deferred.make<void>();
      const { layer } = yield* conversations(
        changing(store, () => ({
          append: () =>
            Deferred.await(answered).pipe(
              // The session is over when the write fails.
              Effect.andThen(Effect.sleep("20 millis")),
              Effect.andThen(Effect.fail(full)),
            ),
        })),
        {
          scripts: [script("lost")],
          sandbox: {
            ...available,
            save: () => Effect.asVoid(Deferred.succeed(answered, undefined)),
          },
        },
      );
      yield* Effect.gen(function* () {
        const service = yield* Conversations;
        const { conversation } = yield* service.start(request("Question"), as(ada));
        const { turns, messages } = yield* until(
          conversation.id,
          ([turn]) => turn?.state._tag === "Failed" || turn?.state._tag === "Succeeded",
        );
        assert.strictEqual(failureMessage(turns[0]), eventsLost);
        assert.deepStrictEqual(
          messages.map(({ role }) => role),
          ["member"],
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

describe("a conversation that can't be saved after its answer", () => {
  const unsaved =
    "The answer above is complete, but usine couldn't save the conversation, so a later turn may not remember it. The disk is full";

  it.live.each([
    { session: "no text", events: [], answer: "Done", texts: ["Done"], failure: unsaved },
    {
      session: "its answer as a text",
      events: ["Checking…", "Done\n"],
      answer: "Done",
      texts: ["Checking…", "Done\n"],
      failure: unsaved,
    },
    {
      session: "its answer as a text without the answer's last line break",
      events: ["Done"],
      answer: "Done\n",
      texts: ["Done"],
      failure: unsaved,
    },
    {
      session: "a blank answer",
      events: ["Checking…"],
      answer: "\n",
      texts: ["Checking…"],
      failure: "The disk is full",
    },
  ])(
    "refers only to an answer that stays readable, once, after a session with $session",
    ({ events, answer, texts, failure }) =>
      Effect.gen(function* () {
        const store = yield* memoryStore;
        const { layer } = yield* conversations(store, {
          scripts: [{ ...script(answer), events }],
          sandbox: {
            ...available,
            save: () => Effect.fail(SupervisorUnavailable.make({ message: "The disk is full" })),
          },
        });
        yield* Effect.gen(function* () {
          const service = yield* Conversations;
          const { conversation } = yield* service.start(request("Question"), as(ada));
          const { turns } = yield* until(
            conversation.id,
            ([turn]) => turn?.state._tag === "Failed",
          );
          assert.strictEqual(failureMessage(turns[0]), failure);
          const stored = yield* service.events(conversation.id, 0, 100);
          assert.deepStrictEqual(
            stored.flatMap(({ event }) => (event._tag === "TextOutput" ? [event.text] : [])),
            texts,
          );
        }).pipe(asOperator, Effect.provide(layer));
      }).pipe(Effect.scoped),
  );
});
