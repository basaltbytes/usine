import { assert, describe, it } from "@effect/vitest";
import { LINK_PROTOCOL } from "@usine/api/computer/link";
import type { GitHubUserId } from "@usine/core/access";
import { changeBusLayer } from "@usine/core/changes";
import { ComputerId, ComputerName } from "@usine/core/computer";
import { CommitSha } from "@usine/core/repository";
import { DateTime, Deferred, Effect, Exit, Fiber, Layer, Option, Ref, Scope } from "effect";
import { TestClock } from "effect/testing";
import { Computers, computersLayer } from "../../src/computers/computers.ts";
import { memoryComputerStoreLayer } from "../../src/computers/memory.ts";
import { ComputerStore, ComputerStoreError, type Sighting } from "../../src/computers/store.ts";
import { Conversations } from "../../src/conversation/conversations.ts";
import { conversationInstance } from "../conversation/events/fixture.ts";
import {
  ada,
  as,
  conversations,
  grace,
  memoryStore,
  message,
  request,
} from "../conversation/fixture.ts";
import { brain } from "../conversation/harness.ts";
import { asOperator, connect, laptop, onLaptop, reportOf } from "./fixture.ts";

/** A computer store in memory. After `hold`, its next write of a sighting waits for `open`. */
const gatedStore = Effect.gen(function* () {
  const gate = yield* Ref.make(Option.none<Record<"reached" | "open", Deferred.Deferred<void>>>());
  const layer = Layer.effect(
    ComputerStore,
    Effect.map(ComputerStore, (computers) => ({
      ...computers,
      see: (sighting: Sighting) =>
        Effect.gen(function* () {
          const held = yield* Ref.getAndSet(gate, Option.none());
          if (Option.isSome(held)) {
            yield* Deferred.succeed(held.value.reached, undefined);
            yield* Deferred.await(held.value.open);
          }
          return yield* computers.see(sighting);
        }),
    })),
  ).pipe(Layer.provide(memoryComputerStoreLayer));
  const hold = Effect.gen(function* () {
    const held = { reached: yield* Deferred.make<void>(), open: yield* Deferred.make<void>() };
    yield* Ref.set(gate, Option.some(held));
    return held;
  });
  return { hold, layer };
});

describe("a member's computers", () => {
  const expectComputers = (member: GitHubUserId, expected: Array<[string, boolean]>) =>
    Effect.gen(function* () {
      const computers = yield* Computers;
      const all = yield* computers.list(member);
      const listed = all.map(({ computer, connected }) => [String(computer.name), connected]);
      assert.deepStrictEqual(listed, expected);
    });

  it.live("shows whether each is connected, and never takes a removed one back", () =>
    Effect.gen(function* () {
      const store = yield* memoryStore;
      const { layer } = yield* conversations(store, { scripts: [] });
      yield* Effect.gen(function* () {
        const computers = yield* Computers;
        const computer = yield* connect(ada);
        yield* expectComputers(ada.id, [["ada-laptop", true]]);
        yield* expectComputers(grace.id, []);
        yield* computers.rename(ada.id, laptop, ComputerName.make("Studio"));
        const hidden = yield* computers.remove(grace.id, laptop).pipe(Effect.flip);
        assert.strictEqual(hidden._tag, "ComputerNotFound");
        yield* computers.remove(ada.id, laptop);
        yield* computer.disconnect;
        yield* expectComputers(ada.id, []);
        yield* computer.say({ _tag: "HarnessesChecked", harnesses: [reportOf("Claude Max")] });
        yield* expectComputers(ada.id, []);
        const refused = yield* connect(ada).pipe(Effect.flip);
        assert.strictEqual(refused._tag, "ComputerRemoved");
        yield* expectComputers(ada.id, []);
        const back = yield* connect(ada, Effect.succeed(true), { id: ComputerId.make("laptop-2") });
        yield* back.disconnect;
        yield* expectComputers(ada.id, [["ada-laptop", false]]);
      }).pipe(asOperator, Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  // Catches a computer that hears of a removal that a restart of the instance then undoes.
  it.live("stores a removal before it ends the link, also when the request goes away", () =>
    Effect.gen(function* () {
      const stored = yield* Deferred.make<void>();
      const answer = yield* Deferred.make<void>();
      const failing = yield* Ref.make(true);
      const store = Layer.effect(
        ComputerStore,
        Effect.map(ComputerStore, (computers) => ({
          ...computers,
          remove: (...of: Parameters<typeof computers.remove>) =>
            Effect.gen(function* () {
              if (yield* Ref.getAndSet(failing, false))
                return yield* ComputerStoreError.make({
                  operation: "remove a computer",
                  cause: "full",
                });
              const removed = yield* computers.remove(...of);
              yield* Deferred.succeed(stored, undefined);
              yield* Deferred.await(answer);
              return removed;
            }),
        })),
      ).pipe(Layer.provide(memoryComputerStoreLayer));
      yield* Effect.gen(function* () {
        const computers = yield* Computers;
        const computer = yield* connect(ada);
        const failed = yield* computers.remove(ada.id, laptop).pipe(Effect.flip);
        assert.strictEqual(failed._tag, "ComputerStoreError");
        yield* expectComputers(ada.id, [["ada-laptop", true]]);

        const ended = yield* Effect.forkScoped(computer.ended);
        const removing = yield* Effect.forkScoped(computers.remove(ada.id, laptop));
        yield* Deferred.await(stored);
        assert.isUndefined(ended.pollUnsafe(), "the link ends once the removal is stored");
        const interrupting = yield* Effect.forkScoped(Fiber.interrupt(removing), {
          startImmediately: true,
        });
        yield* Deferred.succeed(answer, undefined);
        yield* Fiber.join(interrupting);
        const reason = yield* Fiber.join(ended).pipe(Effect.timeout("2 seconds"));
        assert.strictEqual(reason, "removed");
      }).pipe(Effect.provide(computersLayer.pipe(Layer.provide([store, changeBusLayer]))));
    }).pipe(Effect.scoped),
  );

  it.live("checks again with the computer's next report, or says why there is none", () =>
    Effect.gen(function* () {
      const store = yield* memoryStore;
      const failing = yield* Ref.make(false);
      const { layer } = yield* conversations(store, {
        scripts: [],
        computers: Layer.effect(
          ComputerStore,
          Effect.map(ComputerStore, (computers) => ({
            ...computers,
            see: (sighting: Sighting) =>
              Effect.flatMap(Ref.get(failing), (fails) =>
                fails
                  ? ComputerStoreError.make({ operation: "store a computer", cause: "full" })
                  : computers.see(sighting),
              ),
          })),
        ).pipe(Layer.provide(memoryComputerStoreLayer)),
      });
      yield* Effect.gen(function* () {
        const computers = yield* Computers;
        const computer = yield* connect(ada);
        const check = Effect.gen(function* () {
          const checking = yield* computers
            .check(ada.id, laptop)
            .pipe(Effect.result, Effect.forkScoped);
          yield* computer.take("CheckHarnesses");
          return checking;
        });
        const delayed = yield* check;
        yield* Effect.sleep("100 millis");
        assert.isUndefined(delayed.pollUnsafe(), "the check waits for the report");
        yield* computer.say({ _tag: "HarnessesChecked", harnesses: [reportOf("Claude Pro")] });
        const reported = yield* Fiber.join(delayed);
        assert(reported._tag === "Success");
        assert.deepStrictEqual(reported.success.computer.harnesses, [reportOf("Claude Pro")]);

        const unstored = yield* check;
        yield* Ref.set(failing, true);
        yield* computer.say({ _tag: "HarnessesChecked", harnesses: [reportOf("Claude Max")] });
        const failed = yield* Fiber.join(unstored);
        assert(failed._tag === "Failure");
        assert.strictEqual(failed.failure._tag, "ComputerStoreError");
        // The open link has the newer report, which neither a rename nor the disconnection loses.
        yield* Ref.set(failing, false);
        const listed = Effect.map(computers.list(ada.id), (all) =>
          all.map(({ computer, connected }) => ({ ...computer, connected })),
        );
        const [live] = yield* listed;
        assert.deepStrictEqual(live?.harnesses, [reportOf("Claude Max")]);
        const studio = ComputerName.make("Studio");
        const renamed = yield* computers.rename(ada.id, laptop, studio);
        assert.deepStrictEqual(renamed.computer.harnesses, [reportOf("Claude Max")]);

        const lost = yield* check;
        yield* computer.disconnect;
        const ended = yield* Fiber.join(lost).pipe(Effect.timeout("2 seconds"));
        assert(ended._tag === "Failure");
        assert.strictEqual(ended.failure._tag, "ComputerNotConnected");
        const [stored] = yield* listed;
        assert(stored !== undefined);
        assert.isFalse(stored.connected);
        assert.strictEqual(stored.name, studio);
        assert.deepStrictEqual(stored.harnesses, [reportOf("Claude Max")]);
      }).pipe(asOperator, Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  it.live("stores a late report before the removal or the newer link that follows it", () =>
    Effect.gen(function* () {
      const { hold, layer: store } = yield* gatedStore;
      yield* Effect.gen(function* () {
        const computers = yield* Computers;
        /** Runs `change` while the store still writes a report of `computer`. */
        const during = Effect.fn(function* <A, E, R>(
          computer: Effect.Success<ReturnType<typeof connect>>,
          change: Effect.Effect<A, E, R>,
        ) {
          const held = yield* hold;
          const reporting = yield* computer
            .say({ _tag: "HarnessesChecked", harnesses: [reportOf("API key")] })
            .pipe(Effect.forkScoped);
          yield* Deferred.await(held.reached);
          const changing = yield* change.pipe(Effect.forkScoped);
          // Long enough for a change that doesn't wait for the report to end before it.
          yield* Effect.sleep("50 millis");
          yield* Deferred.succeed(held.open, undefined);
          yield* Fiber.join(reporting);
          return yield* Fiber.join(changing);
        });
        const older = yield* connect(ada);
        yield* during(older, connect(ada));
        const { computer } = yield* computers.get(ada.id, laptop);
        assert.deepStrictEqual(computer.harnesses, [reportOf("Claude Max")]);

        const newest = yield* connect(ada);
        yield* during(newest, computers.remove(ada.id, laptop));
        yield* expectComputers(ada.id, []);
      }).pipe(
        Effect.provide(computersLayer.pipe(Layer.provide(Layer.merge(store, changeBusLayer)))),
      );
    }).pipe(Effect.scoped),
  );

  // Catches a stop that ends or stores only some of the links, and a link that opens after it, whose
  // last connection nothing stores.
  it.effect("ends every link when the instance stops, and refuses a later hello", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const context = yield* computersLayer.pipe(
        Layer.provide(Layer.merge(memoryComputerStoreLayer, changeBusLayer)),
        Layer.buildWithScope(scope),
      );
      yield* Effect.gen(function* () {
        const computers = yield* Computers;
        // Two members can have computers with the same ID.
        const links = yield* Effect.forEach([ada, grace], (member) =>
          Effect.map(connect(member), ({ ended }) => ({ member, ended })),
        );
        yield* TestClock.adjust("1 minute");
        const stoppedAt = yield* DateTime.now;
        yield* Scope.close(scope, Exit.void);
        for (const { member, ended } of links) {
          const reason = yield* ended.pipe(Effect.timeout("2 seconds"), TestClock.withLive);
          assert.strictEqual(reason, "stopped");
          const { computer, connected } = yield* computers.get(member.id, laptop);
          assert.isFalse(connected);
          assert.deepStrictEqual(computer.lastSeen, stoppedAt);
        }
        const refused = yield* connect(ada).pipe(Effect.flip);
        assert.strictEqual(refused._tag, "InstanceStopping");
      }).pipe(Effect.provide(context));
    }).pipe(Effect.scoped),
  );

  // Catches a stop that doesn't wait for a computer that connects, whose link then stays open.
  it.live("ends the link of a computer that still connects when the instance stops", () =>
    Effect.gen(function* () {
      const { hold, layer: store } = yield* gatedStore;
      const scope = yield* Scope.make();
      const context = yield* computersLayer.pipe(
        Layer.provide(Layer.merge(store, changeBusLayer)),
        Layer.buildWithScope(scope),
      );
      yield* Effect.gen(function* () {
        const held = yield* hold;
        const connecting = yield* connect(ada).pipe(Effect.forkScoped);
        yield* Deferred.await(held.reached);
        const stopping = yield* Scope.close(scope, Exit.void).pipe(Effect.forkScoped);
        // Long enough for a stop that doesn't wait for the connection to end before it.
        yield* Effect.sleep("50 millis");
        yield* Deferred.succeed(held.open, undefined);
        const computer = yield* Fiber.join(connecting);
        yield* Fiber.join(stopping);
        const reason = yield* computer.ended.pipe(Effect.timeout("2 seconds"));
        assert.strictEqual(reason, "stopped");
        yield* expectComputers(ada.id, [["ada-laptop", false]]);
      }).pipe(Effect.provide(context));
    }).pipe(Effect.scoped),
  );

  it.effect("gives a computer a minute to answer a check", () =>
    Effect.gen(function* () {
      const computers = yield* Computers;
      const computer = yield* connect(ada);
      const checking = yield* computers.check(ada.id, laptop).pipe(Effect.flip, Effect.forkScoped);
      yield* computer.take("CheckHarnesses");
      yield* TestClock.adjust("59 seconds");
      assert.isUndefined(checking.pollUnsafe(), "the check still waits");
      yield* TestClock.adjust("1 second");
      const failed = yield* Fiber.join(checking);
      assert.strictEqual(failed._tag, "ComputerNotConnected");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        computersLayer.pipe(Layer.provide(Layer.merge(memoryComputerStoreLayer, changeBusLayer))),
      ),
    ),
  );

  it.effect("takes a report that it didn't ask for only every 10 seconds", () =>
    Effect.gen(function* () {
      const computers = yield* Computers;
      const computer = yield* connect(ada);
      const say = (signIn: string) =>
        computer.say({ _tag: "HarnessesChecked", harnesses: [reportOf(signIn)] });
      const expectReport = Effect.fn(function* (signIn: string) {
        const { computer: stored } = yield* computers.get(ada.id, laptop);
        assert.deepStrictEqual(stored.harnesses, [reportOf(signIn)]);
      });
      yield* say("Claude Pro");
      yield* TestClock.adjust("9 seconds");
      yield* say("API key");
      yield* expectReport("Claude Pro");
      // A member who signed in and checks again doesn't wait.
      const checking = yield* computers.check(ada.id, laptop).pipe(Effect.forkScoped);
      yield* computer.take("CheckHarnesses");
      yield* say("Claude Max");
      yield* Fiber.join(checking);
      yield* expectReport("Claude Max");
      yield* say("API key");
      yield* expectReport("Claude Max");
      yield* TestClock.adjust("10 seconds");
      yield* say("API key");
      yield* expectReport("API key");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        computersLayer.pipe(Layer.provide(Layer.merge(memoryComputerStoreLayer, changeBusLayer))),
      ),
    ),
  );

  // Catches a report from before a check that answers it, one that the instance drops, and one that
  // names another computer.
  it.effect("stores a repeated hello of the computer, which answers no check", () =>
    Effect.gen(function* () {
      const computers = yield* Computers;
      const computer = yield* connect(ada);
      const greet = (id: ComputerId, signIn: string) =>
        computer.say({
          _tag: "Hello",
          protocol: LINK_PROTOCOL,
          version: "0.10.0",
          computer: id,
          name: ComputerName.make("ada-laptop"),
          harnesses: [reportOf(signIn)],
        });
      const expectReport = Effect.fn(function* (signIn: string) {
        const { computer: stored } = yield* computers.get(ada.id, laptop);
        assert.deepStrictEqual(stored.harnesses, [reportOf(signIn)]);
      });
      yield* greet(ComputerId.make("another"), "API key");
      yield* expectReport("Claude Max");
      const checking = yield* computers.check(ada.id, laptop).pipe(Effect.forkScoped);
      yield* computer.take("CheckHarnesses");
      yield* greet(laptop, "API key");
      yield* expectReport("API key");
      yield* TestClock.adjust("1 second");
      assert.isUndefined(checking.pollUnsafe(), "the check waits for its own report");
      yield* computer.say({ _tag: "HarnessesChecked", harnesses: [reportOf("Claude Pro")] });
      const checked = yield* Fiber.join(checking);
      assert.deepStrictEqual(checked.computer.harnesses, [reportOf("Claude Pro")]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        computersLayer.pipe(Layer.provide(Layer.merge(memoryComputerStoreLayer, changeBusLayer))),
      ),
    ),
  );

  it.effect("keeps at most 20 computers of a member", () =>
    Effect.gen(function* () {
      const computers = yield* Computers;
      const idOf = (index: number) => ComputerId.make(`computer-${index}`);
      const open = (id: ComputerId) =>
        Effect.flatMap(connect(ada, Effect.succeed(true), { id }), ({ disconnect }) => disconnect);
      yield* Effect.forEach(
        Array.from({ length: 20 }, (_, index) => idOf(index)),
        open,
      );
      const refused = yield* Effect.flip(open(idOf(20)));
      assert.strictEqual(refused._tag, "TooManyComputers");
      yield* open(idOf(0));
      yield* connect(grace);
      yield* computers.remove(ada.id, idOf(0));
      yield* open(idOf(20));
      const kept = yield* computers.list(ada.id);
      assert.lengthOf(kept, 20);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        computersLayer.pipe(Layer.provide(Layer.merge(memoryComputerStoreLayer, changeBusLayer))),
      ),
    ),
  );

  it.live("reads the sources of an open turn only, and only for that computer's member", () =>
    Effect.gen(function* () {
      const store = yield* memoryStore;
      const { current, layer } = yield* conversations(store, { scripts: [] });
      const two = yield* conversationInstance({ supervisor: brain }, ["acme/app", "acme/web"]);
      yield* Ref.set(current, two);
      yield* Effect.gen(function* () {
        const service = yield* Conversations;
        const computers = yield* Computers;
        const computer = yield* connect(ada);
        yield* service.start(
          { ...request("Hello"), message: { ...message("Hello"), ...onLaptop } },
          as(ada),
        );
        const { seat } = yield* computer.openSeat;
        const [other, source] = seat.sources;
        assert(other !== undefined && source !== undefined);
        const found = yield* computers.source(ada.id, laptop, source.repository, source.revision);
        assert.strictEqual(Option.getOrThrow(found).repository, source.repository);
        const older = CommitSha.make("f".repeat(40));
        const stale = yield* computers.source(ada.id, laptop, source.repository, older);
        assert.isTrue(Option.isNone(stale), "a turn reads one revision of each repository");
        const expectReadable = (member: GitHubUserId, expected: boolean) =>
          Effect.map(
            computers.source(member, laptop, source.repository, source.revision),
            (readable) => assert.strictEqual(Option.isSome(readable), expected),
          );
        yield* expectReadable(ada.id, true);
        yield* expectReadable(grace.id, false);
        yield* computer.say({
          _tag: "TurnFailed",
          turn: seat.turn,
          message: "Stopped",
          limit: Option.none(),
        });
        yield* computer.take("CloseSeat");
        yield* expectReadable(ada.id, false);
      }).pipe(asOperator, Effect.provide(layer));
    }).pipe(Effect.scoped),
  );
});
