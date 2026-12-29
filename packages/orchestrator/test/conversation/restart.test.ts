// @module-tag timing
import { assert, describe, it } from "@effect/vitest";
import { RequestPermissions } from "@usine/core/access";
import { type Turn } from "@usine/core/conversation";
import { CallTarget, OperationCall, OperationName } from "@usine/core/permission-request";
import { Deferred, Effect, Exit, Fiber, Layer, Option, Ref, Scope } from "effect";
import { TestClock } from "effect/testing";
import { Conversations } from "../../src/conversation/conversations.ts";
import { ConversationStore, ConversationStoreError } from "../../src/conversation/store.ts";
import { Permissions } from "../../src/conversation/permissions/permissions.ts";
import { SupervisorHandover } from "../../src/conversation/handover.ts";
import { memoryPermissionStoreLayer } from "../../src/conversation/permissions/memory.ts";
import { sqliteStores } from "./events/fixture.ts";
import { losingSession, script } from "./harness.ts";
import {
  ada,
  as,
  conversations,
  eventsStored,
  grace,
  holdingReads,
  staleRead,
  until,
  memoryStore,
  message,
  operator,
  project,
  request,
} from "./fixture.ts";

const states = (turns: ReadonlyArray<Turn>) => turns.map(({ state }) => state._tag);
/** One SQLite store; layers built on it again share its records. */
const sqliteStore = Effect.map(
  Layer.build(Layer.merge(sqliteStores, memoryPermissionStoreLayer)),
  (context) => Layer.succeedContext(context),
);
type Transition = ConversationStore["Service"]["transition"];
/** `store`, whose turn transitions run as `change` says. */
const changing = (
  store: Effect.Success<typeof sqliteStore>,
  change: (write: ReturnType<Transition>, to: Parameters<Transition>[1]) => ReturnType<Transition>,
) =>
  Layer.effect(
    ConversationStore,
    Effect.map(ConversationStore, (stored) =>
      ConversationStore.of({
        ...stored,
        transition: (from, to) => change(stored.transition(from, to), to),
      }),
    ),
  ).pipe(Layer.provideMerge(store));
/** `store`, whose cancellations return only after `signal`, once they are committed. */
const holdingCancel = (
  store: Effect.Success<typeof sqliteStore>,
  committed: Deferred.Deferred<void>,
  signal: Deferred.Deferred<void>,
) =>
  Layer.effect(
    ConversationStore,
    Effect.map(ConversationStore, (stored) =>
      ConversationStore.of({
        ...stored,
        cancel: (turn, by) =>
          stored
            .cancel(turn, by)
            .pipe(
              Effect.tap(Deferred.succeed(committed, undefined)),
              Effect.tap(Deferred.await(signal)),
            ),
      }),
    ),
  ).pipe(Layer.provideMerge(store));
const asOperator = Effect.provideService(RequestPermissions, operator);

describe("conversations across a restart", () => {
  it.live("runs a turn that a restart cut again in its conversation, before the queued one", () =>
    Effect.gen(function* () {
      const store = yield* memoryStore;
      const never = yield* Deferred.make<void>();
      const before = yield* conversations(store, { scripts: [script("lost", Option.some(never))] });
      const first = yield* Scope.make();
      const running = yield* Layer.buildWithScope(before.layer, first);
      const id = yield* Effect.gen(function* () {
        const service = yield* Conversations;
        const started = yield* service.start(request("Long question"), as(ada));
        yield* until(started.conversation.id, (turns) => turns[0]?.state._tag === "Running");
        yield* service.post(started.conversation.id, message("Queued question"), as(ada));
        // The usage report reaches the store before the process stops.
        yield* eventsStored(started.conversation.id, 3);
        return started.conversation.id;
      }).pipe(asOperator, Effect.provideContext(running));
      yield* Scope.close(first, Exit.void);
      const release = yield* Deferred.make<void>();
      const after = yield* conversations(store, {
        scripts: [script("answered after restart"), script("answered next")],
        released: Deferred.await(release),
      });
      yield* Effect.gen(function* () {
        const service = yield* Conversations;
        yield* service.post(id, message("Posted while held"), as(ada));
        const held = yield* service.read(id);
        assert.deepStrictEqual(states(held.turns), ["Running", "Queued", "Queued"]);
        assert.isEmpty(after.starts, "no session opens before the release");
        yield* Deferred.succeed(release, undefined);
        const done = yield* until(id, (turns) => turns[1]?.state._tag === "Succeeded");
        assert.deepStrictEqual<ReadonlyArray<ReadonlyArray<unknown>>>(
          done.messages.map(({ role, body }) => [role, body]),
          [
            ["member", "Long question"],
            ["member", "Queued question"],
            ["member", "Posted while held"],
            ["supervisor", "answered after restart"],
            ["supervisor", "answered next"],
          ],
        );
      }).pipe(asOperator, Effect.provide(after.layer));
      const [again, next] = after.observed;
      assert.include(again?.message, "usine restarted while you worked on the message below");
      assert.include(again?.message, "Long question");
      assert.notInclude(next?.message, "usine restarted");
      assert.strictEqual(again?.spent, 40, "the tokens of the cut session still count");
    }).pipe(Effect.scoped),
  );

  it.live("cuts a running turn at the handover's limit, and starts none after it began", () =>
    Effect.gen(function* () {
      const store = yield* memoryStore;
      const late = yield* Deferred.make<void>();
      const { layer, starts } = yield* conversations(store, {
        scripts: [script("too late", Option.some(late)), script("must not start")],
      });
      yield* Effect.gen(function* () {
        const service = yield* Conversations;
        const handover = yield* SupervisorHandover;
        const started = yield* service.start(request("Long question"), as(ada));
        const id = started.conversation.id;
        yield* eventsStored(id, 3);
        yield* service.post(id, message("Queued question"), as(grace));
        yield* handover.finish("20 millis");
        // The runtime stays open, as while an attempt still prepares its checkout.
        yield* Deferred.succeed(late, undefined);
        yield* service.start(request("Asked during the handover"), as(grace));
        yield* Effect.sleep("50 millis");
        const stored = yield* service.read(id);
        assert.deepStrictEqual(states(stored.turns), ["Running", "Queued"]);
        assert.deepStrictEqual(
          stored.messages.map(({ role }) => role),
          ["member", "member"],
          "the cut turn stores no late answer",
        );
        assert.lengthOf(starts, 1);
      }).pipe(asOperator, Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  it.live.each([
    { when: "after the handover cut it", during: false },
    { when: "while the handover cuts it", during: true },
  ])("keeps a turn canceled $when, and never runs it again", ({ during }) =>
    Effect.gen(function* () {
      const store = yield* sqliteStore;
      const never = yield* Deferred.make<void>();
      const before = yield* conversations(store, { scripts: [script("lost", Option.some(never))] });
      const id = yield* Effect.gen(function* () {
        const service = yield* Conversations;
        const handover = yield* SupervisorHandover;
        const started = yield* service.start(request("Long question"), as(ada));
        const conversation = started.conversation.id;
        yield* eventsStored(conversation, 3);
        const [running] = started.turns;
        if (running === undefined) return assert.fail("The conversation has no turn");
        yield* service.post(conversation, message("Queued question"), as(grace));
        const cancel = service.cancel(conversation, running.id, grace.login);
        const canceled = during
          ? yield* Effect.all([handover.finish("0 millis"), cancel], {
              concurrency: "unbounded",
            }).pipe(Effect.map(([, turn]) => turn))
          : yield* handover.finish("20 millis").pipe(
              // The runtime stays open, as while an attempt still prepares its checkout.
              Effect.andThen(Effect.sleep("100 millis")),
              Effect.andThen(cancel),
            );
        if (canceled.state._tag !== "Canceled") return assert.fail(canceled.state._tag);
        assert.strictEqual(canceled.state.by, grace.login);
        assert.deepStrictEqual(
          Option.map(canceled.state.usage, ({ totalTokens }) => Number(totalTokens)),
          Option.some(40),
          "the tokens of the canceled turn still count",
        );
        return conversation;
      }).pipe(
        Effect.timeout("10 seconds"),
        asOperator,
        Effect.scoped,
        Effect.provide(before.layer),
      );

      const after = yield* conversations(store, { scripts: [script("answered next")] });
      yield* Effect.gen(function* () {
        const done = yield* until(id, (turns) => turns[1]?.state._tag === "Succeeded");
        assert.deepStrictEqual(states(done.turns), ["Canceled", "Succeeded"]);
      }).pipe(asOperator, Effect.provide(after.layer));
      assert.lengthOf(after.starts, 1, "only the queued turn opens a session");
      assert.include(after.observed[0]?.message, "Queued question");
    }).pipe(Effect.scoped),
  );

  it.live.each([
    { when: "just before it ends as canceled", written: false, handover: false },
    { when: "during a handover, just before it ends as canceled", written: false, handover: true },
    { when: "just after it ended as canceled", written: true, handover: false },
  ])("keeps a turn canceled when the caller and the process stop $when", ({ written, handover }) =>
    Effect.gen(function* () {
      const store = yield* sqliteStore;
      const never = yield* Deferred.make<void>();
      const reached = yield* Deferred.make<void>();
      const stuck = Deferred.succeed(reached, undefined).pipe(Effect.andThen(Effect.never));
      const before = yield* conversations(
        changing(store, (write, to) =>
          to.state._tag !== "Canceled" ? write : written ? Effect.andThen(write, stuck) : stuck,
        ),
        { scripts: [script("lost", Option.some(never))] },
      );
      const id = yield* Effect.gen(function* () {
        const service = yield* Conversations;
        const supervisor = yield* SupervisorHandover;
        const started = yield* service.start(request("Long question"), as(ada));
        const conversation = started.conversation.id;
        yield* eventsStored(conversation, 3);
        const [running] = started.turns;
        if (running === undefined) return assert.fail("The conversation has no turn");
        yield* service.post(conversation, message("Queued question"), as(grace));
        const caller = yield* service
          .cancel(conversation, running.id, grace.login)
          .pipe(Effect.forkChild);
        yield* Deferred.await(reached);
        yield* Fiber.interrupt(caller);
        if (handover) yield* supervisor.finish("0 millis");
        return conversation;
      }).pipe(
        Effect.timeout("10 seconds"),
        asOperator,
        Effect.scoped,
        Effect.provide(before.layer),
      );

      const after = yield* conversations(store, { scripts: [script("answered next")] });
      const done = yield* until(id, (turns) => turns[1]?.state._tag === "Succeeded").pipe(
        asOperator,
        Effect.provide(after.layer),
      );
      assert.deepStrictEqual(states(done.turns), ["Canceled", "Succeeded"]);
      const state = done.turns[0]?.state;
      if (state?._tag !== "Canceled") return assert.fail("The turn isn't canceled");
      assert.strictEqual(state.by, grace.login);
      assert.deepStrictEqual(
        Option.map(state.usage, ({ totalTokens }) => Number(totalTokens)),
        Option.some(40),
      );
      assert.lengthOf(after.starts, 1, "only the queued turn opens a session");
      assert.include(after.observed[0]?.message, "Queued question");
    }).pipe(Effect.scoped),
  );

  it.live.each([
    { end: "answers", dies: false },
    { end: "fails", dies: true },
  ])("cancels a turn that $end between the stored cancellation and its signal", ({ dies }) =>
    Effect.gen(function* () {
      const store = yield* sqliteStore;
      const committed = yield* Deferred.make<void>();
      const signal = yield* Deferred.make<void>();
      const reply = yield* Deferred.make<void>();
      const { layer } = yield* conversations(holdingCancel(store, committed, signal), {
        scripts: [{ ...script("late", Option.some(reply)), dies }, script("answered next")],
      });
      yield* Effect.gen(function* () {
        const service = yield* Conversations;
        const { conversation, turns } = yield* service.start(request("Long question"), as(ada));
        yield* eventsStored(conversation.id, 3);
        const [running] = turns;
        if (running === undefined) return assert.fail("The conversation has no turn");
        yield* service.post(conversation.id, message("Queued question"), as(ada));
        const caller = yield* service
          .cancel(conversation.id, running.id, grace.login)
          .pipe(Effect.forkChild);
        yield* Deferred.await(committed);
        yield* Deferred.succeed(reply, undefined);
        const done = yield* until(conversation.id, (all) => all[1]?.state._tag === "Succeeded");
        yield* Deferred.succeed(signal, undefined);
        const { state } = yield* Fiber.join(caller);
        if (state._tag !== "Canceled") return assert.fail(state._tag);
        assert.strictEqual(state.by, grace.login);
        assert.strictEqual(Number(Option.getOrThrow(state.usage).totalTokens), 40);
        assert.deepStrictEqual(states(done.turns), ["Canceled", "Succeeded"]);
        assert.deepStrictEqual<ReadonlyArray<unknown>>(
          done.messages.map(({ body }) => body),
          ["Long question", "Queued question", "answered next"],
          "the canceled turn stores no reply",
        );
      }).pipe(asOperator, Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    { next: "the process stops", stops: true },
    { next: "the worker goes on", stops: false },
  ])(
    "keeps a cancellation that is stored just before the turn is queued again, when $next",
    ({ stops }) =>
      Effect.gen(function* () {
        const store = yield* sqliteStore;
        const answering = yield* Deferred.make<void>();
        const canceling = yield* Deferred.make<void>();
        const requeuing = yield* Deferred.make<void>();
        const committed = yield* Deferred.make<void>();
        const requeued = yield* Deferred.make<void>();
        const before = yield* conversations(
          Layer.effect(
            ConversationStore,
            Effect.map(ConversationStore, (stored) =>
              ConversationStore.of({
                ...stored,
                answer: (from, to, reply) =>
                  from.message !== 1
                    ? stored.answer(from, to, reply)
                    : Effect.andThen(
                        Deferred.succeed(answering, undefined),
                        Effect.fail(
                          ConversationStoreError.make({
                            operation: "store a turn's answer",
                            cause: new Error("The disk is full"),
                          }),
                        ),
                      ),
                // The cancellation commits between the worker's read and its write.
                cancel: (turn, by) =>
                  Deferred.succeed(canceling, undefined).pipe(
                    Effect.andThen(Deferred.await(requeuing)),
                    Effect.andThen(stored.cancel(turn, by)),
                    Effect.tap(Deferred.succeed(committed, undefined)),
                  ),
                transition: (from, to) =>
                  to.state._tag !== "Queued"
                    ? stored.transition(from, to)
                    : Deferred.succeed(requeuing, undefined).pipe(
                        Effect.andThen(Deferred.await(committed)),
                        Effect.andThen(Effect.exit(stored.transition(from, to))),
                        Effect.tap(Deferred.succeed(requeued, undefined)),
                        Effect.tap(stops ? Effect.never : Effect.void),
                        Effect.flatten,
                      ),
              }),
            ),
          ).pipe(Layer.provideMerge(store)),
          { scripts: [script("lost"), script("answered next")] },
        );
        const id = yield* Effect.gen(function* () {
          const service = yield* Conversations;
          const { conversation, turns } = yield* service.start(request("Long question"), as(ada));
          const [turn] = turns;
          if (turn === undefined) return assert.fail("The conversation has no turn");
          yield* Deferred.await(answering);
          yield* service.post(conversation.id, message("Queued question"), as(ada));
          const caller = yield* service
            .cancel(conversation.id, turn.id, grace.login)
            .pipe(Effect.forkChild({ startImmediately: true }));
          yield* Deferred.await(canceling);
          // The write of the cancellation goes on without its caller.
          if (stops)
            yield* Fiber.interrupt(caller).pipe(Effect.forkChild({ startImmediately: true }));
          yield* TestClock.adjust("1 minute");
          yield* Deferred.await(requeued);
          if (!stops) assert.strictEqual((yield* Fiber.join(caller)).state._tag, "Canceled");
          return conversation.id;
        }).pipe(asOperator, Effect.scoped, Effect.provide(before.layer));

        const after = yield* conversations(store, { scripts: [script("answered next")] });
        const done = yield* TestClock.withLive(
          until(id, (turns) => turns[1]?.state._tag === "Succeeded"),
        ).pipe(asOperator, Effect.provide(after.layer));
        assert.deepStrictEqual(states(done.turns), ["Canceled", "Succeeded"]);
        const state = done.turns[0]?.state;
        assert(state?._tag === "Canceled");
        assert.strictEqual(state.by, grace.login);
      }).pipe(Effect.scoped),
  );

  // Catches a Stop that puts its own member in place of the one whose Stop was stored first, when
  // it read the turn before that and no worker runs the turn any more.
  it.effect("keeps the member whose Stop was stored first when a second Stop overlaps it", () =>
    Effect.gen(function* () {
      const store = yield* sqliteStore;
      const answering = yield* Deferred.make<void>();
      const refusing = Layer.effect(
        ConversationStore,
        Effect.map(ConversationStore, (stored) =>
          ConversationStore.of({
            ...stored,
            answer: () =>
              Effect.andThen(
                Deferred.succeed(answering, undefined),
                Effect.fail(
                  ConversationStoreError.make({
                    operation: "store a turn's answer",
                    cause: new Error("The disk is full"),
                  }),
                ),
              ),
          }),
        ),
      ).pipe(Layer.provideMerge(store));
      const before = yield* conversations(holdingReads(refusing), { scripts: [script("lost")] });
      // Ada's Stop goes on from the turn as it was before Grace's Stop is stored.
      const readByAda = yield* staleRead(2);
      // Grace's Stop reads the turn again once its worker stopped.
      const readByGrace = yield* staleRead(3);
      const id = yield* Effect.gen(function* () {
        const service = yield* Conversations;
        const { conversation, turns } = yield* service.start(request("Long question"), as(ada));
        const [turn] = turns;
        if (turn === undefined) return assert.fail("The conversation has no turn");
        yield* Deferred.await(answering);
        const stop = (by: typeof ada, read: typeof readByAda) =>
          service.cancel(conversation.id, turn.id, by.login).pipe(
            Effect.map(({ state }) => (state._tag === "Canceled" ? state.by : state._tag)),
            read.during,
            Effect.forkChild({ startImmediately: true }),
          );
        const stopByAda = yield* stop(ada, readByAda);
        yield* Deferred.await(readByAda.reached);
        const stopByGrace = yield* stop(grace, readByGrace);
        yield* TestClock.adjust("1 minute");
        yield* Deferred.await(readByGrace.reached);
        yield* Deferred.succeed(readByAda.release, undefined);
        const endForAda = yield* Fiber.join(stopByAda);
        yield* Deferred.succeed(readByGrace.release, undefined);
        const endForGrace = yield* Fiber.join(stopByGrace);
        assert.deepStrictEqual([endForAda, endForGrace], [grace.login, grace.login]);
        return conversation.id;
      }).pipe(asOperator, Effect.scoped, Effect.provide(before.layer));

      const after = yield* conversations(store, { scripts: [] });
      const { turns } = yield* Effect.flatMap(Conversations, (service) => service.read(id)).pipe(
        asOperator,
        Effect.provide(after.layer),
      );
      const state = turns[0]?.state;
      assert(state?._tag === "Canceled");
      assert.strictEqual(state.by, grace.login, "a restart changes nothing");
    }).pipe(Effect.scoped),
  );

  it.live("answers the other conversations when one can't be read after a restart", () =>
    Effect.gen(function* () {
      const store = yield* memoryStore;
      const never = yield* Deferred.make<void>();
      const before = yield* conversations(store, {
        scripts: [script("lost", Option.some(never)), script("lost too", Option.some(never))],
      });
      const [unreadable, healthy] = yield* Effect.gen(function* () {
        const service = yield* Conversations;
        const ids = [];
        for (const question of ["First question", "Second question"]) {
          const { conversation } = yield* service.start(request(question), as(ada));
          yield* until(conversation.id, ([turn]) => turn?.state._tag === "Running");
          ids.push(conversation.id);
        }
        return ids;
      }).pipe(asOperator, Effect.scoped, Effect.provide(before.layer));
      if (unreadable === undefined || healthy === undefined)
        return assert.fail("The conversations didn't start");

      const after = yield* conversations(
        Layer.effect(
          ConversationStore,
          Effect.map(ConversationStore, (stored) =>
            ConversationStore.of({
              ...stored,
              get: (id) =>
                id === unreadable
                  ? Effect.fail(
                      ConversationStoreError.make({
                        operation: "read a conversation",
                        cause: new Error("A stored message has no body"),
                      }),
                    )
                  : stored.get(id),
            }),
          ),
        ).pipe(Layer.provideMerge(store)),
        { scripts: [script("answered after restart")] },
      );
      yield* until(healthy, ([turn]) => turn?.state._tag === "Succeeded").pipe(
        asOperator,
        Effect.provide(after.layer),
      );
    }).pipe(Effect.scoped),
  );

  it.live("stops the turn when the caller is interrupted before the signal", () =>
    Effect.gen(function* () {
      const store = yield* sqliteStore;
      const committed = yield* Deferred.make<void>();
      const signal = yield* Deferred.make<void>();
      const never = yield* Deferred.make<void>();
      const { layer } = yield* conversations(holdingCancel(store, committed, signal), {
        scripts: [script("lost", Option.some(never))],
      });
      yield* Effect.gen(function* () {
        const service = yield* Conversations;
        const { conversation, turns } = yield* service.start(request("Long question"), as(ada));
        yield* eventsStored(conversation.id, 3);
        const [running] = turns;
        if (running === undefined) return assert.fail("The conversation has no turn");
        const caller = yield* service
          .cancel(conversation.id, running.id, grace.login)
          .pipe(Effect.forkChild);
        yield* Deferred.await(committed);
        const interrupted = yield* Fiber.interrupt(caller).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Deferred.succeed(signal, undefined);
        yield* Fiber.join(interrupted);
        // The runtime stays open, so no recovery ends the turn.
        yield* until(conversation.id, (all) => all[0]?.state._tag === "Canceled");
      }).pipe(asOperator, Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  it.live("keeps a cancellation that arrives while the turn records its new session", () =>
    Effect.gen(function* () {
      const store = yield* sqliteStore;
      const never = yield* Deferred.make<void>();
      const recording = yield* Deferred.make<void>();
      const record = yield* Deferred.make<void>();
      const ending = yield* Deferred.make<void>();
      const before = yield* conversations(
        changing(store, (write, to) => {
          if (to.state._tag === "Canceled")
            return Deferred.succeed(ending, undefined).pipe(Effect.andThen(Effect.never));
          if (to.restarted !== "starting") return write;
          return Deferred.succeed(recording, undefined).pipe(
            Effect.andThen(Deferred.await(record)),
            Effect.andThen(write),
            Effect.uninterruptible,
          );
        }),
        {
          scripts: [script("answered"), script("lost", Option.some(never))],
          sandbox: yield* losingSession(2),
        },
      );
      const id = yield* Effect.gen(function* () {
        const service = yield* Conversations;
        const { conversation } = yield* service.start(request("First question"), as(ada));
        yield* until(conversation.id, (turns) => turns[0]?.state._tag === "Succeeded");
        const { turn } = yield* service.post(conversation.id, message("Long question"), as(ada));
        yield* Deferred.await(recording);
        yield* service.cancel(conversation.id, turn.id, grace.login).pipe(Effect.forkChild);
        yield* Effect.sleep("50 millis");
        yield* Deferred.succeed(record, undefined);
        yield* Deferred.await(ending);
        return conversation.id;
      }).pipe(
        Effect.timeout("10 seconds"),
        asOperator,
        Effect.scoped,
        Effect.provide(before.layer),
      );

      const after = yield* conversations(store, { scripts: [] });
      const done = yield* until(id, (turns) => turns[1]?.state._tag === "Canceled").pipe(
        asOperator,
        Effect.provide(after.layer),
      );
      assert.deepStrictEqual(states(done.turns), ["Succeeded", "Canceled"]);
      assert.isEmpty(after.starts);
    }).pipe(Effect.scoped),
  );

  it.live("runs an approved call once, though the turn makes it again after a restart", () =>
    Effect.gen(function* () {
      const store = yield* memoryStore;
      const call = OperationCall.make({
        operation: OperationName.make("retry"),
        summary: "Retry a failed run",
        arguments: { runId: "run-1" },
        target: CallTarget.make("run run-1"),
        scope: project,
        permission: "operate",
      });
      const never = yield* Deferred.make<void>();
      const before = yield* conversations(store, { scripts: [script("lost", Option.some(never))] });
      yield* Ref.set(before.calls, [call]);
      const first = yield* Scope.make();
      const running = yield* Layer.buildWithScope(before.layer, first);
      const id = yield* Effect.gen(function* () {
        const service = yield* Conversations;
        const permissions = yield* Permissions;
        const started = yield* service.start(request("Retry run 1"), as(ada));
        const conversation = started.conversation.id;
        yield* eventsStored(conversation, 3);
        const [waiting] = yield* permissions.ofConversation(conversation, Option.none());
        if (waiting === undefined) return assert.fail("The turn stored no request");
        yield* service.answer(conversation, waiting.request.id, "once", as(grace));
        return conversation;
      }).pipe(asOperator, Effect.provideContext(running));
      yield* Scope.close(first, Exit.void);
      assert.deepStrictEqual(before.ran, [call]);

      const after = yield* conversations(store, {
        scripts: [script("the run is retrying"), script("reported")],
      });
      const otherRun = OperationCall.make({
        ...call,
        arguments: { runId: "run-2" },
        target: CallTarget.make("run run-2"),
      });
      yield* Ref.set(after.calls, [call, otherRun]);
      yield* Effect.gen(function* () {
        const permissions = yield* Permissions;
        yield* until(id, (turns) => turns[0]?.state._tag === "Succeeded");
        const requests = yield* permissions.ofConversation(id, Option.none());
        assert.sameDeepMembers(
          requests.map(({ request }) => [request.call.target, request.state._tag]),
          [
            [call.target, "Ran"],
            [otherRun.target, "Waiting"],
          ],
          "the call made again returns the first request, and another target asks for its own",
        );
      }).pipe(asOperator, Effect.provide(after.layer));
      assert.isEmpty(after.ran);
      assert.include(after.observed[0]?.message, '"outcome":"ran"');
    }).pipe(Effect.scoped),
  );
});
