// @module-tag timing
import { assert, describe, it } from "@effect/vitest";
import { RequestPermissions } from "@usine/core/access";
import { type Turn } from "@usine/core/conversation";
import { CallTarget, OperationCall, OperationName } from "@usine/core/permission-request";
import { Deferred, Effect, Exit, Layer, Option, Ref, Scope } from "effect";
import { Conversations } from "../../src/conversation/conversations.ts";
import { Permissions } from "../../src/conversation/permissions/permissions.ts";
import { SupervisorHandover } from "../../src/conversation/handover.ts";
import { memoryPermissionStoreLayer } from "../../src/conversation/permissions/memory.ts";
import { sqliteStores } from "./events/fixture.ts";
import { script } from "./harness.ts";
import {
  ada,
  as,
  conversations,
  eventsStored,
  grace,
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
