import { assert, describe, it } from "@effect/vitest";
import { instancePlace } from "@usine/core/computer";
import { CallTarget, OperationCall, OperationName } from "@usine/core/permission-request";
import { Deferred, Effect, Fiber, Layer, Option, Ref } from "effect";
import { Conversations } from "../../src/conversation/conversations.ts";
import { Permissions } from "../../src/conversation/permissions/permissions.ts";
import { ConversationStore } from "../../src/conversation/store.ts";
import {
  ada,
  as,
  conversations,
  memoryStore,
  message,
  project,
  request,
  until,
  withNarrowToken,
} from "../conversation/fixture.ts";
import { script } from "../conversation/harness.ts";
import { asOperator, connect, lastState, onLaptop } from "./fixture.ts";

const retry = OperationCall.make({
  operation: OperationName.make("retry"),
  summary: "Retry a failed run",
  arguments: { runId: "run-1" },
  target: CallTarget.make("run run-1"),
  scope: project,
  permission: "operate",
});

describe("a token with less access than its member", () => {
  it.live("can't choose the member's computer, nor post to a conversation that runs there", () =>
    Effect.gen(function* () {
      const store = yield* memoryStore;
      const { layer } = yield* conversations(store, { scripts: [script("On the instance")] });
      yield* Effect.gen(function* () {
        const service = yield* Conversations;
        const computer = yield* connect(ada);
        const chosen = yield* service
          .start(
            { ...request("Hello"), message: { ...message("Hello"), ...onLaptop } },
            withNarrowToken(ada),
          )
          .pipe(Effect.flip);
        assert.strictEqual(chosen._tag, "ComputerAccessDenied");
        const { conversation } = yield* service.start(
          { ...request("Hello"), message: { ...message("Hello"), ...onLaptop } },
          as(ada),
        );
        yield* computer.answer("Hi", 10);
        yield* lastState(conversation.id, "Succeeded");
        const inherited = yield* service
          .post(conversation.id, message("And my files?"), withNarrowToken(ada))
          .pipe(Effect.flip);
        assert.strictEqual(inherited._tag, "ComputerAccessDenied");
        yield* service.post(
          conversation.id,
          { ...message("On the instance"), place: instancePlace },
          withNarrowToken(ada),
        );
        const { turns } = yield* until(
          conversation.id,
          (all) => all.length === 2 && all[1]?.state._tag === "Succeeded",
        );
        assert.strictEqual(Option.getOrThrow(turns[1]?.ranOn ?? Option.none()).place, "instance");
      }).pipe(asOperator, Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  it.live("runs nothing there when the conversation moves there while its message is stored", () =>
    Effect.gen(function* () {
      const checked = yield* Deferred.make<void>();
      const moved = yield* Deferred.make<void>();
      const memory = yield* memoryStore;
      /** Holds back the token's message once the service checked it. */
      const store = Layer.effect(
        ConversationStore,
        Effect.map(ConversationStore, (current) => ({
          ...current,
          post: (post: Parameters<typeof current.post>[0]) =>
            post.credential._tag === "PostedWithToken"
              ? Deferred.succeed(checked, undefined).pipe(
                  Effect.andThen(Deferred.await(moved)),
                  Effect.andThen(current.post(post)),
                )
              : current.post(post),
        })),
      ).pipe(Layer.provideMerge(memory));
      const { layer } = yield* conversations(store, { scripts: [script("On the instance")] });
      yield* Effect.gen(function* () {
        const service = yield* Conversations;
        const computer = yield* connect(ada);
        const { conversation } = yield* service.start(request("Hello"), as(ada));
        yield* lastState(conversation.id, "Succeeded");
        const posting = yield* service
          .post(conversation.id, message("Read my files"), withNarrowToken(ada))
          .pipe(Effect.forkScoped);
        yield* Deferred.await(checked);
        yield* service.post(conversation.id, { ...message("Move there"), ...onLaptop }, as(ada));
        yield* computer.answer("Here", 10);
        yield* Deferred.succeed(moved, undefined);
        const { turn } = yield* Fiber.join(posting);
        assert.strictEqual(turn.place._tag, "Computer", "the message took the new place");
        const { turns } = yield* lastState(conversation.id, "Failed");
        const state = turns.at(-1)?.state;
        assert(state?._tag === "Failed" && state.failure._tag === "TurnError");
        assert.include(state.failure.message, "This token has less access than your account");
        assert.lengthOf(
          computer.sent.filter((tag) => tag === "OpenSeat"),
          1,
          "only the member's own message ran there",
        );
      }).pipe(asOperator, Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  it.live("has its follow-up turns run where its own turn ran", () =>
    Effect.gen(function* () {
      const store = yield* memoryStore;
      const { calls, layer } = yield* conversations(store, {
        scripts: [script("Asked for a retry"), script("It is retrying")],
      });
      yield* Ref.set(calls, [retry]);
      yield* Effect.gen(function* () {
        const service = yield* Conversations;
        const permissions = yield* Permissions;
        const computer = yield* connect(ada);
        const { conversation } = yield* service.start(request("Retry run 1"), withNarrowToken(ada));
        const { id } = conversation;
        yield* lastState(id, "Succeeded");
        yield* service.post(id, { ...message("From here on, there"), ...onLaptop }, as(ada));
        yield* computer.answer("Here", 10);
        yield* until(id, (turns) => turns.length === 2 && turns[1]?.state._tag === "Succeeded");
        const [waiting] = yield* permissions.ofConversation(id, Option.some(as(ada)));
        assert(waiting !== undefined);
        yield* service.answer(id, waiting.request.id, "once", as(ada));
        const { turns } = yield* until(
          id,
          (all) =>
            all.length === 3 && all[2]?.state._tag !== "Queued" && all[2]?.state._tag !== "Running",
        );
        assert.strictEqual(turns[2]?.state._tag, "Succeeded");
        assert.strictEqual(turns[2]?.place._tag, "Instance");
        assert.lengthOf(
          computer.sent.filter((tag) => tag === "OpenSeat"),
          1,
          "the follow-up opened no seat on the computer",
        );
      }).pipe(asOperator, Effect.provide(layer));
    }).pipe(Effect.scoped),
  );
});
