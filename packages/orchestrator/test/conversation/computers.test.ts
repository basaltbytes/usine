import { assert, describe, it } from "@effect/vitest";
import { LINK_PROTOCOL } from "@usine/api/computer/link";
import { InstanceScope, PermissionGrant, permits, RequestPermissions } from "@usine/core/access";
import { BrainSpec, Harness, ModelId } from "@usine/core/agent/brain";
import { HarnessSession, HarnessSessionId } from "@usine/core/agent/session";
import { type SupervisorPlacementService, SupervisorUnavailable } from "@usine/agents/supervisor";
import { ComputerName, HarnessReport, instancePlace, type RanOn } from "@usine/core/computer";
import { DateTime, Deferred, Effect, Layer, Option, Ref } from "effect";
import { TestClock } from "effect/testing";
import { Computers } from "../../src/computers/computers.ts";
import { Conversations } from "../../src/conversation/conversations.ts";
import { ConversationStore } from "../../src/conversation/store.ts";
import {
  asOperator,
  connect,
  laptop,
  lastState,
  lastText,
  onLaptop,
  register,
  reportOf,
} from "../computers/fixture.ts";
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
import { available, brain, script } from "./harness.ts";

describe("a conversation on a member's computer", () => {
  it.live("runs the turn there, records where it ran, and resumes its session only there", () =>
    Effect.gen(function* () {
      const store = yield* memoryStore;
      const { layer, starts, observed } = yield* conversations(store, {
        scripts: [script("From the instance")],
      });
      yield* Effect.gen(function* () {
        const service = yield* Conversations;
        const computer = yield* connect(ada);
        const started = yield* service.start(
          { ...request("Hello"), message: { ...message("Hello"), ...onLaptop } },
          as(ada),
        );
        const id = started.conversation.id;
        const first = yield* computer.answer("From the laptop", 40);
        assert.deepStrictEqual(first.seat.saved, Option.none());
        assert.strictEqual(first.seat.sources[0]?.repository, "acme/app");
        assert.include(first.run.prompt, "Hello");
        const answered = yield* lastState(id, "Succeeded");
        assert.strictEqual(lastText(answered), "From the laptop");
        const [turn] = answered.turns;
        assert(turn?.state._tag === "Succeeded");
        const ranOn = Option.getOrThrow(turn.ranOn);
        assert.deepStrictEqual(
          [
            ranOn.place,
            Option.getOrNull(ranOn.computer),
            ranOn.member,
            Option.getOrNull(ranOn.signIn),
          ],
          ["computer", "ada-laptop", "ada", "Claude Max"],
        );
        const usage = Option.getOrThrow(turn.state.usage);
        assert.deepStrictEqual(usage.ranOn, turn.ranOn, "the usage says where it was spent");
        const events = yield* service.events(id, 0, 100);
        assert.deepStrictEqual(
          events.map(({ event }) => event._tag),
          ["SessionStarted", "TextOutput", "SessionTokensUpdated"],
        );

        yield* service.post(id, message("And?"), as(ada));
        const second = yield* computer.answer("Again", 60);
        const saved = Option.getOrThrow(second.seat.saved);
        assert.deepStrictEqual([saved.id, saved.cwd], ["laptop-session", "/laptop"]);
        assert.notInclude(second.run.prompt, "<usine-earlier-messages>");
        yield* lastState(id, "Succeeded");
        assert.strictEqual(starts.length, 0, "the instance's own harness ran nothing");
        assert.strictEqual(observed.length, 2, "both turns had the member's tools");

        yield* service.post(id, { ...message("Now there"), place: instancePlace }, as(ada));
        const moved = yield* until(
          id,
          (turns) => turns.length === 3 && turns.at(-1)?.state._tag === "Succeeded",
        );
        assert.strictEqual(lastText(moved), "From the instance");
        assert.strictEqual(starts[0]?._tag, "StartPrompt", "a change of place opens a new session");
        assert.strictEqual(moved.turns.at(-1)?.restarted, "replayed");

        yield* service.post(id, { ...message("And back"), ...onLaptop }, as(ada));
        const back = yield* computer.answer("On the laptop", 10);
        assert.include(back.run.prompt, "From the instance", "the new session gets the messages");
        const last = yield* lastState(id, "Succeeded");
        assert.strictEqual(last.turns.at(-1)?.restarted, "replayed");
      }).pipe(asOperator, Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  it.live("starts a new session once, when the computer no longer has the saved one", () =>
    Effect.gen(function* () {
      const store = yield* memoryStore;
      const { layer } = yield* conversations(store, { scripts: [] });
      yield* Effect.gen(function* () {
        const service = yield* Conversations;
        const computer = yield* connect(ada);
        const { conversation } = yield* service.start(
          {
            ...request("The word is heron"),
            message: { ...message("The word is heron"), ...onLaptop },
          },
          as(ada),
        );
        yield* computer.answer("Noted", 10);
        yield* lastState(conversation.id, "Succeeded");

        yield* service.post(conversation.id, message("Which word?"), as(ada));
        const { seat, run } = yield* computer.openSeat;
        assert.isTrue(run.resume);
        assert.notInclude(run.prompt, "heron");
        yield* computer.say({ _tag: "SessionMissing", turn: seat.turn });
        const again = yield* computer.take("RunTurn");
        assert.isFalse(again.resume);
        assert.include(again.prompt, "The word is heron");
        // A computer that says it again has no other session to start.
        yield* computer.say({ _tag: "SessionMissing", turn: seat.turn });
        const failed = yield* lastState(conversation.id, "Failed");
        assert.strictEqual(failed.turns.at(-1)?.restarted, "starting");
        assert.lengthOf(
          computer.sent.filter((tag) => tag === "RunTurn"),
          3,
        );
      }).pipe(asOperator, Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  it.live("waits for a computer that isn't connected, with the turns after it, and then runs", () =>
    Effect.gen(function* () {
      const store = yield* memoryStore;
      const first = yield* conversations(store, { scripts: [] });
      const id = yield* Effect.gen(function* () {
        const service = yield* Conversations;
        yield* register(ada);
        const { conversation } = yield* service.start(
          { ...request("Hello"), message: { ...message("Hello"), ...onLaptop } },
          as(ada),
        );
        yield* lastState(conversation.id, "Waiting");
        yield* service.post(conversation.id, message("And me"), as(grace));
        const held = yield* service.read(conversation.id);
        assert.deepStrictEqual(
          held.turns.map(({ state }) => state._tag),
          ["Waiting", "Queued"],
        );
        const [waiting] = held.turns;
        assert(waiting?.state._tag === "Waiting");
        assert.strictEqual(waiting.state.name, "ada-laptop");
        return conversation.id;
      }).pipe(asOperator, Effect.scoped, Effect.provide(first.layer));
      // The turn still waits after a restart, which knows the computer only when it connects.
      const second = yield* conversations(store, { scripts: [script("For Grace")] });
      yield* Effect.gen(function* () {
        const computer = yield* connect(ada);
        yield* computer.answer("Back", 10);
        const done = yield* until(id, (turns) =>
          turns.every(({ state }) => state._tag === "Succeeded"),
        );
        assert.deepStrictEqual(
          done.messages.flatMap(({ role, body }) => (role === "supervisor" ? [String(body)] : [])),
          ["Back", "For Grace"],
        );
        const ran = done.turns.map(({ ranOn }) => Option.getOrThrow(ranOn).place);
        assert.deepStrictEqual(ran, ["computer", "instance"]);
      }).pipe(asOperator, Effect.provide(second.layer));
    }).pipe(Effect.scoped),
  );

  it.live("moves a waiting turn to the instance when a member asks, and only a waiting one", () =>
    Effect.gen(function* () {
      const store = yield* memoryStore;
      const { layer } = yield* conversations(store, { scripts: [script("On the instance")] });
      yield* Effect.gen(function* () {
        const service = yield* Conversations;
        yield* register(ada);
        const { conversation } = yield* service.start(
          { ...request("Hello"), message: { ...message("Hello"), ...onLaptop } },
          as(ada),
        );
        const waiting = yield* lastState(conversation.id, "Waiting");
        const [turn] = waiting.turns;
        assert(turn !== undefined);
        yield* service.move(conversation.id, turn.id, grace.login);
        const done = yield* lastState(conversation.id, "Succeeded");
        assert.strictEqual(lastText(done), "On the instance");
        const again = yield* service.move(conversation.id, turn.id, grace.login).pipe(Effect.flip);
        assert.strictEqual(again._tag, "TurnNotWaiting");
        assert.strictEqual(done.conversation.place._tag, "Computer", "later turns wait again");
        yield* service.post(conversation.id, message("Next"), as(ada));
        const next = yield* lastState(conversation.id, "Waiting");
        const last = next.turns.at(-1);
        assert(last !== undefined);
        const canceled = yield* service.cancel(conversation.id, last.id, grace.login);
        assert.strictEqual(canceled.state._tag, "Canceled");
      }).pipe(asOperator, Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  it.live("fails the turn of a computer that disconnects, and runs it again on the next link", () =>
    Effect.gen(function* () {
      const store = yield* memoryStore;
      const { layer } = yield* conversations(store, { scripts: [] });
      yield* Effect.gen(function* () {
        const service = yield* Conversations;
        const computer = yield* connect(ada);
        const { conversation } = yield* service.start(
          { ...request("Hello"), message: { ...message("Hello"), ...onLaptop } },
          as(ada),
        );
        yield* computer.openSeat;
        yield* computer.disconnect;
        const failed = yield* lastState(conversation.id, "Failed");
        const state = failed.turns[0]?.state;
        assert(state?._tag === "Failed" && state.failure._tag === "TurnError");
        assert.strictEqual(
          state.failure.message,
          "ada-laptop disconnected before the answer was complete.",
        );
        const again = yield* connect(ada);
        yield* service.post(conversation.id, message("Hello"), as(ada));
        yield* again.answer("Hi", 10);
        yield* lastState(conversation.id, "Succeeded");
      }).pipe(asOperator, Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  it.live(
    "fails at the harness's usage limit with its reset time, and tells the computer to stop on a cancel",
    () =>
      Effect.gen(function* () {
        const store = yield* memoryStore;
        const { layer } = yield* conversations(store, { scripts: [] });
        yield* Effect.gen(function* () {
          const service = yield* Conversations;
          const computer = yield* connect(ada);
          const { conversation } = yield* service.start(
            { ...request("Hello"), message: { ...message("Hello"), ...onLaptop } },
            as(ada),
          );
          const { seat } = yield* computer.openSeat;
          const resetsAt = Option.some(DateTime.makeUnsafe("2026-12-24T18:00:00Z"));
          yield* computer.say({
            _tag: "TurnFailed",
            turn: seat.turn,
            message: "You've hit your session limit",
            limit: Option.some({ resetsAt }),
          });
          const failed = yield* lastState(conversation.id, "Failed");
          const state = failed.turns[0]?.state;
          assert(state?._tag === "Failed" && state.failure._tag === "LimitReached");
          assert.deepStrictEqual(state.failure.resetsAt, resetsAt);
          yield* computer.take("CloseSeat");

          const { turn } = yield* service.post(conversation.id, message("Again"), as(ada));
          yield* computer.openSeat;
          const canceled = yield* service.cancel(conversation.id, turn.id, grace.login);
          assert.strictEqual(canceled.state._tag, "Canceled");
          const closed = yield* computer.take("CloseSeat");
          assert.strictEqual(closed.turn, turn.id);
        }).pipe(asOperator, Effect.provide(layer));
      }).pipe(Effect.scoped),
  );

  it.live("never runs another member's turn there, nor lets them choose the computer", () =>
    Effect.gen(function* () {
      const store = yield* memoryStore;
      const { layer } = yield* conversations(store, { scripts: [script("For Grace")] });
      yield* Effect.gen(function* () {
        const service = yield* Conversations;
        const computer = yield* connect(ada);
        const { conversation } = yield* service.start(
          { ...request("Hello"), message: { ...message("Hello"), ...onLaptop } },
          as(ada),
        );
        yield* computer.answer("For Ada", 10);
        yield* lastState(conversation.id, "Succeeded");
        const refused = yield* service
          .post(conversation.id, { ...message("Mine"), ...onLaptop }, as(grace))
          .pipe(Effect.flip);
        assert.strictEqual(refused._tag, "ComputerNotFound");
        yield* service.post(conversation.id, message("And me?"), as(grace));
        const done = yield* until(
          conversation.id,
          (turns) => turns.length === 2 && turns.at(-1)?.state._tag === "Succeeded",
        );
        assert.strictEqual(lastText(done), "For Grace");
        const places = done.turns.map(({ ranOn }) => Option.getOrThrow(ranOn).place);
        assert.deepStrictEqual(places, ["computer", "instance"]);
      }).pipe(asOperator, Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  it.live(
    "refuses a harness that can't run there, and takes a computer without an instance supervisor",
    () =>
      Effect.gen(function* () {
        const store = yield* memoryStore;
        const { layer } = yield* conversations(store, { scripts: [], settings: {} });
        yield* Effect.gen(function* () {
          const service = yield* Conversations;
          const computer = yield* connect(ada);
          const pi = BrainSpec.make({
            ...brain,
            harness: Harness.make("pi"),
            model: ModelId.make("openai/gpt-6"),
          });
          const refused = yield* service
            .start(
              {
                ...request("Hello"),
                message: { ...message("Hello"), place: { ...onLaptop.place, brain: pi } },
              },
              as(ada),
            )
            .pipe(Effect.flip);
          assert.strictEqual(refused._tag, "SupervisorNotReady");
          const { conversation } = yield* service.start(
            { ...request("Hello"), message: { ...message("Hello"), ...onLaptop } },
            as(ada),
          );
          yield* computer.answer("Here", 10);
          yield* lastState(conversation.id, "Succeeded");
        }).pipe(asOperator, Effect.provide(layer));
      }).pipe(Effect.scoped),
  );
});

describe("a turn that can't run on its computer", () => {
  it.live("moves only when the instance admits both its mover and its poster", () =>
    Effect.gen(function* () {
      const store = yield* memoryStore;
      const admin = [PermissionGrant.make({ permission: "admin", scope: InstanceScope.make() })];
      const onlyAdmins = "Only instance admins can ask it.";
      const host: SupervisorPlacementService = {
        ...available,
        kind: "host",
        refusal: (given) =>
          permits(given, "admin", InstanceScope.make())
            ? Option.none()
            : Option.some(SupervisorUnavailable.make({ message: onlyAdmins })),
      };
      const { grants, layer, refused } = yield* conversations(store, {
        scripts: [script("On the host")],
        sandbox: host,
      });
      yield* Effect.gen(function* () {
        const service = yield* Conversations;
        yield* register(ada);
        const { conversation } = yield* service.start(
          { ...request("Hello"), message: { ...message("Hello"), ...onLaptop } },
          as(ada),
        );
        const { turns } = yield* lastState(conversation.id, "Waiting");
        const [turn] = turns;
        assert(turn !== undefined);
        const moveAs = (mover: ReadonlyArray<PermissionGrant>) =>
          service
            .move(conversation.id, turn.id, grace.login)
            .pipe(Effect.provideService(RequestPermissions, mover));
        const expectRefused = Effect.fn(function* (
          mover: ReadonlyArray<PermissionGrant>,
          reason: string,
        ) {
          const error = yield* Effect.flip(moveAs(mover));
          assert(error._tag === "SupervisorNotReady");
          assert.strictEqual(error.message, reason);
          const kept = yield* service.read(conversation.id);
          assert.deepStrictEqual(kept.turns, turns, "the turn keeps its waiting place");
        });

        yield* expectRefused(admin, `The turn runs with the access of ada. ${onlyAdmins}`);
        yield* Ref.set(grants, admin);
        yield* expectRefused(operator, onlyAdmins);
        yield* Ref.set(grants, []);
        yield* expectRefused(admin, "ada can no longer operate on project factory.");
        yield* Ref.set(grants, admin);
        yield* Ref.set(refused, Option.some("ada's token was revoked."));
        yield* expectRefused(admin, "ada's token was revoked.");
        yield* Ref.set(refused, Option.none());
        yield* moveAs(admin);
        const done = yield* lastState(conversation.id, "Succeeded");
        assert.strictEqual(lastText(done), "On the host");
      }).pipe(asOperator, Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  it.live("lets the turns behind it run once a member cancels it", () =>
    Effect.gen(function* () {
      const store = yield* memoryStore;
      const { layer } = yield* conversations(store, { scripts: [script("For Grace")] });
      yield* Effect.gen(function* () {
        const service = yield* Conversations;
        yield* register(ada);
        const { conversation } = yield* service.start(
          { ...request("Hello"), message: { ...message("Hello"), ...onLaptop } },
          as(ada),
        );
        const { turns } = yield* lastState(conversation.id, "Waiting");
        const [waiting] = turns;
        assert(waiting !== undefined);
        yield* service.post(conversation.id, message("And me"), as(grace));
        // The post wakes the worker, which finds the waiting turn and stops: only the cancel can
        // wake it again.
        yield* Effect.sleep("100 millis");
        yield* service.cancel(conversation.id, waiting.id, grace.login);
        const done = yield* lastState(conversation.id, "Succeeded");
        assert.strictEqual(lastText(done), "For Grace");
      }).pipe(asOperator, Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  it.effect(
    "fails when the computer doesn't open its seat in 10 minutes, and the next one runs",
    () =>
      Effect.gen(function* () {
        const store = yield* memoryStore;
        const { layer } = yield* conversations(store, { scripts: [script("For Grace")] });
        yield* Effect.gen(function* () {
          const service = yield* Conversations;
          const computer = yield* connect(ada);
          const { conversation } = yield* service.start(
            { ...request("Hello"), message: { ...message("Hello"), ...onLaptop } },
            as(ada),
          );
          yield* computer.take("OpenSeat");
          yield* service.post(conversation.id, message("And me"), as(grace));
          yield* TestClock.adjust("599 seconds");
          const before = yield* service.read(conversation.id);
          assert.strictEqual(before.turns[0]?.state._tag, "Running");
          yield* TestClock.adjust("1 second");
          const { turns } = yield* TestClock.withLive(lastState(conversation.id, "Succeeded"));
          const state = turns[0]?.state;
          assert(state?._tag === "Failed" && state.failure._tag === "TurnError");
          assert.strictEqual(
            state.failure.message,
            "ada-laptop wasn't ready for this turn after 10 minutes. Try again.",
          );
          yield* computer.take("CloseSeat");
        }).pipe(asOperator, Effect.provide(layer));
      }).pipe(Effect.scoped),
  );

  it.live.each([
    {
      why: "is signed out",
      change: { signedIn: false, signIn: Option.none() },
      line: "Claude Code isn't signed in on ada-laptop.",
    },
    {
      why: "offers no models",
      change: { models: [] },
      line: "Claude Code on ada-laptop offers no models. Check its account there.",
    },
  ])("fails before the computer hears of it when its harness still $why", ({ change, line }) =>
    Effect.gen(function* () {
      const store = yield* memoryStore;
      const { layer } = yield* conversations(store, { scripts: [] });
      const unusable = HarnessReport.make({ ...reportOf("Claude Max"), ...change });
      yield* Effect.gen(function* () {
        const service = yield* Conversations;
        const computer = yield* connect(ada, Effect.succeed(true), { report: unusable });
        const { conversation } = yield* service.start(
          { ...request("Hello"), message: { ...message("Hello"), ...onLaptop } },
          as(ada),
        );
        yield* computer.take("CheckHarnesses");
        yield* computer.say({ _tag: "HarnessesChecked", harnesses: [unusable] });
        const { turns } = yield* lastState(conversation.id, "Failed");
        const state = turns[0]?.state;
        assert(state?._tag === "Failed" && state.failure._tag === "TurnError");
        assert.strictEqual(state.failure.message, line);
        assert.notInclude(computer.sent, "OpenSeat");

        // The member fixes it, so the computer's next report is another one.
        yield* service.post(conversation.id, message("Again"), as(ada));
        yield* computer.take("CheckHarnesses");
        yield* computer.say({ _tag: "HarnessesChecked", harnesses: [reportOf("Claude Pro")] });
        yield* computer.answer("Hi", 10);
        const answered = yield* lastState(conversation.id, "Succeeded");
        const ranOn = Option.getOrThrow(answered.turns[1]?.ranOn ?? Option.none());
        assert.strictEqual(Option.getOrNull(ranOn.signIn), "Claude Pro");
      }).pipe(asOperator, Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  // Catches a turn and a usage with the sign-in from before the computer was out of reach.
  it.live("records the sign-in that its computer reports last before the seat opens", () =>
    Effect.gen(function* () {
      const store = yield* memoryStore;
      const { layer } = yield* conversations(store, { scripts: [] });
      yield* Effect.gen(function* () {
        const service = yield* Conversations;
        const computer = yield* connect(ada);
        const { conversation } = yield* service.start(
          { ...request("Hello"), message: { ...message("Hello"), ...onLaptop } },
          as(ada),
        );
        const seat = yield* computer.take("OpenSeat");
        const signInOf = (ranOn: Option.Option<RanOn>) =>
          Option.getOrNull(Option.flatMap(ranOn, ({ signIn }) => signIn));
        const opening = yield* service.read(conversation.id);
        assert.strictEqual(signInOf(opening.turns[0]?.ranOn ?? Option.none()), null);
        yield* computer.say({
          _tag: "Hello",
          protocol: LINK_PROTOCOL,
          version: "0.10.0",
          computer: laptop,
          name: ComputerName.make("ada-laptop"),
          harnesses: [reportOf("Claude Pro")],
        });
        yield* computer.accept(seat);
        const running = yield* service.read(conversation.id);
        assert.strictEqual(signInOf(running.turns[0]?.ranOn ?? Option.none()), "Claude Pro");
        yield* computer.reply(seat, "Hi", 10);
        const { turns } = yield* lastState(conversation.id, "Succeeded");
        const [turn] = turns;
        assert(turn?.state._tag === "Succeeded");
        const usage = Option.getOrThrow(turn.state.usage);
        const events = yield* service.events(conversation.id, 0, 100);
        const reported = events.flatMap(({ event }) =>
          event._tag === "SessionTokensUpdated" ? [event.ranOn] : [],
        );
        const recorded = [turn.ranOn, usage.ranOn, ...reported].map((ranOn) =>
          String(signInOf(ranOn)),
        );
        assert.deepStrictEqual(recorded, ["Claude Pro", "Claude Pro", "Claude Pro"]);
      }).pipe(asOperator, Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  it.live("waits when the computer's token lost some of its member's access", () =>
    Effect.gen(function* () {
      const store = yield* memoryStore;
      const { layer } = yield* conversations(store, { scripts: [] });
      yield* Effect.gen(function* () {
        const service = yield* Conversations;
        const computers = yield* Computers;
        const covers = yield* Ref.make(true);
        const computer = yield* connect(ada, Ref.get(covers));
        yield* Ref.set(covers, false);
        const { conversation } = yield* service.start(
          { ...request("Hello"), message: { ...message("Hello"), ...onLaptop } },
          as(ada),
        );
        yield* lastState(conversation.id, "Waiting");
        const reason = yield* computer.ended;
        assert.strictEqual(reason, "unauthorized");
        const listed = yield* computers.list(ada.id);
        assert.deepStrictEqual(
          listed.map(({ connected }) => connected),
          [false],
        );
        const covering = yield* connect(ada);
        yield* covering.answer("Back", 10);
        yield* lastState(conversation.id, "Succeeded");
      }).pipe(asOperator, Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  it.live("fails when another process replaces the computer while its seat opens", () =>
    Effect.gen(function* () {
      const store = yield* memoryStore;
      const { layer } = yield* conversations(store, { scripts: [] });
      yield* Effect.gen(function* () {
        const service = yield* Conversations;
        const computers = yield* Computers;
        const older = yield* connect(ada);
        const { conversation } = yield* service.start(
          { ...request("Hello"), message: { ...message("Hello"), ...onLaptop } },
          as(ada),
        );
        const seat = yield* older.take("OpenSeat");
        const newer = yield* connect(ada);
        const reason = yield* older.ended;
        assert.strictEqual(reason, "replaced");
        const failed = yield* lastState(conversation.id, "Failed");
        const state = failed.turns[0]?.state;
        assert(state?._tag === "Failed" && state.failure._tag === "TurnError");
        assert.include(state.failure.message, "disconnected before the answer was complete");
        // What the older process still says changes neither the turn nor the newer report.
        yield* older.say({
          _tag: "SeatOpened",
          turn: seat.turn,
          cwd: "/laptop",
          restored: false,
        });
        yield* older.say({ _tag: "HarnessesChecked", harnesses: [reportOf("API key")] });
        yield* older.disconnect;
        const { computer, connected } = yield* computers.get(ada.id, laptop);
        assert.isTrue(connected, "the newer link stays open");
        assert.deepStrictEqual(computer.harnesses, [reportOf("Claude Max")]);
        yield* service.post(conversation.id, message("Again"), as(ada));
        yield* newer.answer("Hi", 10);
        yield* lastState(conversation.id, "Succeeded");
      }).pipe(asOperator, Effect.provide(layer));
    }).pipe(Effect.scoped),
  );
});

it.live("fails a turn whose computer is replaced before its seat opens", () =>
  Effect.gen(function* () {
    const store = yield* memoryStore;
    const preparing = yield* Deferred.make<void>();
    const prepared = yield* Deferred.make<void>();
    const { layer } = yield* conversations(store, {
      scripts: [],
      preparing: Effect.andThen(Deferred.succeed(preparing, undefined), Deferred.await(prepared)),
    });
    yield* Effect.gen(function* () {
      const service = yield* Conversations;
      const older = yield* connect(ada);
      const { conversation } = yield* service.start(
        { ...request("Hello"), message: { ...message("Hello"), ...onLaptop } },
        as(ada),
      );
      yield* Deferred.await(preparing);
      const newer = yield* connect(ada);
      yield* Deferred.succeed(prepared, undefined);
      const { turns } = yield* lastState(conversation.id, "Failed");
      const state = turns[0]?.state;
      assert(state?._tag === "Failed" && state.failure._tag === "TurnError");
      assert.strictEqual(
        state.failure.message,
        "ada-laptop disconnected before the answer was complete.",
      );
      assert.isEmpty(older.sent, "the replaced process hears nothing of the turn");
      yield* service.post(conversation.id, message("Again"), as(ada));
      yield* newer.answer("Hi", 10);
      yield* lastState(conversation.id, "Succeeded");
    }).pipe(asOperator, Effect.provide(layer));
  }).pipe(Effect.scoped),
);

it.live("keeps a turn's prompt from a computer that loses its access once the seat is open", () =>
  Effect.gen(function* () {
    const restarting = yield* Deferred.make<void>();
    const recorded = yield* Deferred.make<void>();
    const memory = yield* memoryStore;
    /** Holds back the write that comes between the seat of a new session and its prompt. */
    const store = Layer.effect(
      ConversationStore,
      Effect.map(ConversationStore, (current) => ({
        ...current,
        transition: (...[from, to]: Parameters<typeof current.transition>) =>
          to.state._tag === "Running" && to.restarted === "starting"
            ? Deferred.succeed(restarting, undefined).pipe(
                Effect.andThen(Deferred.await(recorded)),
                Effect.andThen(current.transition(from, to)),
              )
            : current.transition(from, to),
      })),
    ).pipe(Layer.provideMerge(memory));
    const { layer } = yield* conversations(store, { scripts: [script("On the instance")] });
    yield* Effect.gen(function* () {
      const service = yield* Conversations;
      const computers = yield* Computers;
      const covers = yield* Ref.make(true);
      const computer = yield* connect(ada, Ref.get(covers));
      const { conversation } = yield* service.start(request("Hello"), as(ada));
      yield* lastState(conversation.id, "Succeeded");
      yield* service.post(conversation.id, { ...message("A secret"), ...onLaptop }, as(ada));
      const { turn } = yield* computer.take("OpenSeat");
      yield* computer.say({ _tag: "SeatOpened", turn, cwd: "/laptop", restored: false });
      yield* Deferred.await(restarting);
      yield* Ref.set(covers, false);
      const link = yield* computers.link(ada.id, laptop);
      assert.isTrue(Option.isNone(link));
      const reason = yield* computer.ended;
      assert.strictEqual(reason, "unauthorized");
      yield* Deferred.succeed(recorded, undefined);
      yield* lastState(conversation.id, "Failed");
      // The turn fails even when the prompt goes out, so only the channel tells the two apart.
      assert.notInclude(computer.sent, "RunTurn");
    }).pipe(asOperator, Effect.provide(layer));
  }).pipe(Effect.scoped),
);

describe("an answer of a computer", () => {
  it.live("fails a turn that answers without a harness session, and runs the next one", () =>
    Effect.gen(function* () {
      const store = yield* memoryStore;
      const { layer } = yield* conversations(store, { scripts: [] });
      yield* Effect.gen(function* () {
        const service = yield* Conversations;
        const computer = yield* connect(ada);
        const { conversation } = yield* service.start(
          { ...request("Hello"), message: { ...message("Hello"), ...onLaptop } },
          as(ada),
        );
        const { seat } = yield* computer.openSeat;
        const session = HarnessSession.make({ id: HarnessSessionId.make("none"), cwd: "/laptop" });
        yield* computer.say({
          _tag: "TurnAnswered",
          turn: seat.turn,
          message: "Hi",
          session,
        });
        yield* lastState(conversation.id, "Failed");
        yield* service.post(conversation.id, message("Again"), as(ada));
        yield* computer.answer("Hi", 10);
        yield* lastState(conversation.id, "Succeeded");
      }).pipe(asOperator, Effect.provide(layer));
    }).pipe(Effect.scoped),
  );
});
