import { NodeCrypto } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { administratorPermissions, GitHubUserId, TokenId } from "@usine/core/access";
import {
  AnchorReference,
  PostedWithSession,
  PostedWithToken,
  TurnMember,
  cancelTurn,
} from "@usine/core/conversation";
import { CycleGeneration } from "@usine/core/cycle-budget";
import { OperatorLogin } from "@usine/core/operator";
import { EnginePersistenceError } from "@usine/engine/engine";
import { DateTime, Effect, Layer, Option } from "effect";
import { TestClock } from "effect/testing";
import { dispatchMatches } from "../../../src/conversation/events/dispatch.ts";
import { SupervisorEvents, type EventJournal } from "../../../src/conversation/events/events.ts";
import { SupervisorReady } from "../../../src/conversation/model.ts";
import { posting } from "../../../src/conversation/posting.ts";
import { ConversationStore } from "../../../src/conversation/store.ts";
import { fixedInstance } from "../../support/current-instance.ts";
import { conversationInstance, failureMatch, history, saveRules, withRules } from "./fixture.ts";

const ada = {
  member: TurnMember.make({ id: GitHubUserId.make(1), login: OperatorLogin.make("ada") }),
  credential: PostedWithSession.make({}),
};
const grace = {
  member: TurnMember.make({ id: GitHubUserId.make(2), login: OperatorLogin.make("grace") }),
  credential: PostedWithSession.make({}),
};
const device = { ...ada, credential: PostedWithToken.make({ tokenId: TokenId.make("device") }) };
const paused = (name: string) => ({ name, paused: true, instruction: "Explain " + name });
const enabled = (name: string) => ({ ...paused(name), paused: false });

export const journalContract = (
  name: string,
  stores: Layer.Layer<EventJournal | ConversationStore>,
) =>
  describe("EventJournal: " + name, () => {
    const services = SupervisorEvents.layer(() => Effect.succeed(administratorPermissions)).pipe(
      Layer.provideMerge(Layer.mergeAll(history, stores, NodeCrypto.layer)),
    );
    const setup = Effect.gen(function* () {
      const instance = yield* conversationInstance({});
      const events = yield* SupervisorEvents;
      const conversations = yield* ConversationStore;
      const { postEvent } = yield* posting(
        conversations,
        fixedInstance(instance),
        Effect.succeed(SupervisorReady.make({})),
      );
      return { instance, events, conversations, postEvent };
    });
    it.effect("keeps an instance rule out of a project conversation on the same anchor", () =>
      Effect.gen(function* () {
        const { instance, events, postEvent } = yield* setup;
        const rules = (paused: boolean) =>
          withRules(instance, [
            { ...enabled("project"), paused },
            { ...enabled("instance"), paused, scope: { _tag: "Instance" } },
          ]);
        const initial = yield* rules(true);
        yield* saveRules(initial, ada);
        const live = yield* rules(false);
        yield* saveRules(live, ada);
        const active = yield* events.active(live.config);
        for (const name of ["project", "instance"]) {
          const subscription = active.find(({ rule }) => rule.name === name);
          assert(subscription !== undefined);
          yield* events.journal.record(name, failureMatch(subscription));
        }
        const queued = yield* dispatchMatches(events.journal, active, Option.none(), postEvent);
        assert.deepStrictEqual(
          queued.map(({ conversation }) => conversation.scope._tag),
          ["Project", "Instance"],
        );
      }).pipe(Effect.provide(services)),
    );
    it.effect("defers a refused group and lets the next rule use the daily budget", () =>
      Effect.gen(function* () {
        const { instance, events, postEvent } = yield* setup;
        const names = ["first", "second"];
        const initial = yield* withRules(instance, names.map(paused));
        yield* saveRules(initial, ada);
        const live = yield* withRules(instance, names.map(enabled));
        yield* saveRules(live, ada);
        const active = yield* events.active(live.config);
        const { journal } = events;
        for (const sub of active) {
          const key = sub.rule.name;
          yield* journal.record(key, {
            ...failureMatch(sub),
            reference: AnchorReference.make(key),
          });
        }
        const refused = active.map((sub) =>
          sub.rule.name === "first" ? { ...sub, grants: [] } : sub,
        );
        const queued = yield* dispatchMatches(journal, refused, Option.some(1), postEvent);
        assert.deepStrictEqual<ReadonlyArray<string>>(
          queued.flatMap(({ rules }) => rules),
          ["second"],
        );
        const pending = yield* journal.matches;
        assert.deepStrictEqual(
          pending.map(({ key }) => key),
          ["first"],
        );
        const retry = yield* dispatchMatches(journal, active, Option.some(2), postEvent);
        assert.deepStrictEqual<ReadonlyArray<string>>(
          retry.flatMap(({ rules }) => rules),
          ["first"],
        );
      }).pipe(Effect.provide(services)),
    );
    it.effect("rolls back both posting and charging on failure and charges a retry only once", () =>
      Effect.gen(function* () {
        const { instance, events, conversations, postEvent } = yield* setup;
        const initial = yield* withRules(instance, [paused("first")]);
        yield* saveRules(initial, ada);
        const live = yield* withRules(instance, [enabled("first")]);
        yield* saveRules(live, ada);
        const active = yield* events.active(live.config);
        const [subscription] = active;
        assert(subscription !== undefined);
        const match = failureMatch(subscription);
        const { journal } = events;
        yield* journal.record("a", match);
        yield* journal.record("a", match);
        const failing = {
          ...journal,
          charge: (...args: Parameters<typeof journal.charge>) =>
            journal
              .charge(...args)
              .pipe(
                Effect.andThen(
                  Effect.fail(
                    EnginePersistenceError.make({ operation: "charge", cause: "write failed" }),
                  ),
                ),
              ),
        };
        yield* dispatchMatches(failing, active, Option.none(), postEvent).pipe(Effect.flip);
        const turns = yield* conversations.open;
        const count = yield* journal.count;
        assert.isEmpty(turns);
        assert.strictEqual(count, 0);
        const pending = yield* journal.matches;
        assert.lengthOf(pending, 1);
        const retry = yield* dispatchMatches(journal, active, Option.none(), postEvent);
        assert.lengthOf(retry, 1);
        const today = yield* journal.count;
        assert.strictEqual(today, 1);
        yield* TestClock.adjust("1 day");
        const tomorrow = yield* journal.count;
        const cycles = yield* journal.cycles(match);
        assert.strictEqual(tomorrow, 0);
        assert.strictEqual(cycles, 1);
        const reset = yield* journal.cycles({ ...match, generation: CycleGeneration.make(1) });
        assert.strictEqual(reset, 0);
      }).pipe(Effect.provide(services)),
    );
    it.effect(
      "rejects stale instructions and separates members and device credentials on the same anchor",
      () =>
        Effect.gen(function* () {
          const { instance, events, conversations, postEvent } = yield* setup;
          const initial = yield* withRules(instance, ["first", "second", "third"].map(paused));
          yield* saveRules(initial, ada);
          const live = yield* withRules(instance, ["first", "second", "third"].map(enabled));
          yield* saveRules(live, ada);
          const original = yield* events.active(live.config);
          for (const sub of original)
            yield* events.journal.record("old-" + sub.rule.name, failureMatch(sub));
          const second = { ...enabled("second"), instruction: "Review second" };
          const edited = yield* withRules(instance, [enabled("first"), second, paused("third")]);
          yield* saveRules(edited, grace);
          const stale = yield* events.active(live.config);
          assert.deepStrictEqual(
            stale.map((s) => s.rule.name),
            ["first"],
          );
          const current = yield* events.active(edited.config);
          assert.deepStrictEqual(
            current.map((s) => s.rule.name),
            ["first", "second"],
          );
          const dispatch = (rules: typeof current) =>
            dispatchMatches(events.journal, rules, Option.none(), postEvent);
          const [posted] = yield* dispatch(current);
          assert(posted !== undefined);
          const finish = Effect.fn("Test.finish")(function* (
            actor: typeof ada | typeof device,
            expected: string,
          ) {
            const [turn] = yield* conversations.open;
            assert(turn !== undefined);
            assert.deepStrictEqual(turn.member, actor.member);
            assert.deepStrictEqual(turn.credential, actor.credential);
            const record = yield* conversations.get(posted.conversation.id);
            const message = Option.getOrNull(record)?.messages.at(-1);
            assert(message?.role === "member");
            assert.include(String(message.body), expected);
            assert.notInclude(String(message.body), "\n\nSupervisor rule");
            const now = yield* DateTime.now;
            yield* conversations.transition(
              turn,
              cancelTurn(turn, now, ada.member.login, Option.none()),
            );
          });
          yield* finish(ada, "Explain first");
          const leftovers = yield* dispatch(current);
          assert.isEmpty(leftovers);
          const resumed = yield* withRules(instance, [enabled("first"), second, enabled("third")]);
          yield* saveRules(resumed, device);
          const active = yield* events.active(resumed.config);
          for (const sub of active)
            yield* events.journal.record("new-" + sub.rule.name, failureMatch(sub));
          for (const [actor, instruction] of [
            [ada, "Explain first"],
            [grace, "Review second"],
            [device, "Explain third"],
          ] as const) {
            const next = yield* dispatch(active);
            assert.lengthOf(next, 1);
            yield* finish(actor, instruction);
          }
        }).pipe(Effect.provide(services)),
    );
  });
