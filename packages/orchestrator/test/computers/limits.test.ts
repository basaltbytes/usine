import { assert, describe, it } from "@effect/vitest";
import { LINK_MAX_CALLS, LINK_MAX_TURN_BYTES, LINK_MAX_TURNS } from "@usine/api/computer/link";
import { type HostTool, SeatRequest, SupervisorTurn } from "@usine/agents/supervisor";
import { AgentSessionId } from "@usine/core/agent/session";
import { ConversationId, TurnId } from "@usine/core/conversation";
import { Deferred, Effect, Exit, Fiber, Layer, Option, Scope } from "effect";
import { Computers } from "../../src/computers/computers.ts";
import { computerPlacement } from "../../src/computers/placement.ts";
import { Conversations } from "../../src/conversation/conversations.ts";
import { ConversationStore } from "../../src/conversation/store.ts";
import {
  ada,
  as,
  conversations,
  grace,
  memoryStore,
  message,
  request,
  until,
} from "../conversation/fixture.ts";
import { brain, scriptedHarness } from "../conversation/harness.ts";
import {
  asOperator,
  connect,
  laptop,
  lastState,
  onLaptop,
  register,
  reportOf,
  textOf,
} from "./fixture.ts";

describe("the limits of a turn on a computer", () => {
  /** Runs a turn with `tools` on ada's computer, once the computer opened its seat. */
  const runTurn = Effect.fn(function* (
    computer: Effect.Success<ReturnType<typeof connect>>,
    tools: ReadonlyArray<HostTool>,
    observe: () => Effect.Effect<void>,
    prompt = "Hello",
  ) {
    const computers = yield* Computers;
    const link = yield* Effect.flatMap(computers.link(ada.id, laptop), Effect.fromOption);
    const turn = TurnId.make("turn-1");
    const conversation = ConversationId.make("conversation-1");
    const placement = computerPlacement(link, { id: turn, conversation }, brain, "Claude Code");
    const session = AgentSessionId.make("conversation-1");
    const { harness, model } = brain;
    const opening = yield* placement
      .open(SeatRequest.make({ conversation: session, harness, model, sources: [] }))
      .pipe(Effect.forkScoped);
    yield* computer.take("OpenSeat");
    yield* computer.say({ _tag: "SeatOpened", turn, cwd: "/laptop", restored: false });
    const seat = yield* Fiber.join(opening);
    const request = SupervisorTurn.make({
      session,
      brain,
      seat,
      saved: Option.none(),
      usage: Option.none(),
      message: prompt,
    });
    const running = yield* placement
      .run<{}>(request, { tools }, observe)
      .pipe(Effect.result, Effect.provide(scriptedHarness([], [])), Effect.forkScoped);
    yield* computer.take("RunTurn");
    const emit = (text: string, bytes = 100) =>
      computer.say({ _tag: "TurnEmitted", turn, event: textOf(session, text) }, bytes);
    return { turn, running, emit };
  });

  it.live("refuses a tool call beyond those that can run at once, and goes on", () =>
    Effect.gen(function* () {
      const store = yield* memoryStore;
      const { layer } = yield* conversations(store, { scripts: [] });
      yield* Effect.gen(function* () {
        const release = yield* Deferred.make<void>();
        const slow: HostTool = {
          name: "slow",
          description: "Waits",
          parameters: { type: "object" },
          call: () => Effect.as(Deferred.await(release), { isError: false, text: "done" }),
        };
        const computer = yield* connect(ada);
        const { turn } = yield* runTurn(computer, [slow], () => Effect.void);
        const ids = Array.from({ length: LINK_MAX_CALLS + 1 }, (_, id) => id);
        yield* Effect.forEach(ids, (call) =>
          computer.say({
            _tag: "ToolCalled",
            turn,
            call,
            tool: "slow",
            input: {},
            callId: Option.none(),
          }),
        );
        const refused = yield* computer.take("ToolReturned");
        assert.deepInclude(refused, { call: LINK_MAX_CALLS, isError: true });
        yield* Deferred.succeed(release, undefined);
        const returned = yield* Effect.replicateEffect(
          computer.take("ToolReturned"),
          LINK_MAX_CALLS,
        );
        assert.isTrue(returned.every(({ isError }) => !isError));
      }).pipe(asOperator, Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  it.live("fails a turn that sends more bytes than a turn can", () =>
    Effect.gen(function* () {
      const store = yield* memoryStore;
      const { layer } = yield* conversations(store, { scripts: [] });
      yield* Effect.gen(function* () {
        const computer = yield* connect(ada);
        const { emit, running } = yield* runTurn(computer, [], () => Effect.void);
        yield* emit("Within the limit", LINK_MAX_TURN_BYTES / 2);
        yield* emit("Beyond the limit", LINK_MAX_TURN_BYTES);
        const failed = yield* Fiber.join(running);
        assert(failed._tag === "Failure");
        assert.include(failed.failure.message, "The turn sent more than 256 MiB");
      }).pipe(asOperator, Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  it.live("counts the bytes of what the instance sends, and keeps back what goes beyond", () =>
    Effect.gen(function* () {
      const store = yield* memoryStore;
      const { layer } = yield* conversations(store, { scripts: [] });
      yield* Effect.gen(function* () {
        const expectLimit = Effect.fn(function* ({
          running,
        }: Pick<Effect.Success<ReturnType<typeof runTurn>>, "running">) {
          const failed = yield* Fiber.join(running).pipe(Effect.timeout("2 seconds"));
          assert(failed._tag === "Failure");
          assert.include(failed.failure.message, "The turn sent more than 256 MiB");
        });
        const snow: HostTool = {
          name: "snow",
          description: "Answers with 2,000 characters of 3 bytes each",
          parameters: { type: "object" },
          call: () => Effect.succeed({ isError: false, text: "雪".repeat(2_000) }),
        };
        const computer = yield* connect(ada);
        const answered = yield* runTurn(computer, [snow], () => Effect.void);
        // Room for the 2,000 characters, and not for their 6,000 bytes.
        yield* answered.emit("Almost at the limit", LINK_MAX_TURN_BYTES - 5_000);
        yield* computer.say({
          _tag: "ToolCalled",
          turn: answered.turn,
          call: 1,
          tool: "snow",
          input: {},
          callId: Option.none(),
        });
        yield* expectLimit(answered);
        assert.notInclude(computer.sent, "ToolReturned");

        const again = yield* connect(ada);
        const long = yield* runTurn(again, [], () => Effect.void, "x".repeat(5_000));
        yield* long.emit("Almost at the limit", LINK_MAX_TURN_BYTES - 5_000);
        yield* expectLimit(long);
      }).pipe(asOperator, Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  it.live("starts only so many turns, and has the others wait until one ends", () =>
    Effect.gen(function* () {
      const store = yield* memoryStore;
      const { layer } = yield* conversations(store, { scripts: [] });
      yield* Effect.gen(function* () {
        const service = yield* Conversations;
        const computer = yield* connect(ada);
        const start = Effect.gen(function* () {
          const { conversation, turns } = yield* service.start(
            {
              ...request("Hello"),
              anchor: Option.none(),
              message: { ...message("Hello"), ...onLaptop },
            },
            as(ada),
          );
          const [turn] = turns;
          assert(turn !== undefined);
          return { conversation: conversation.id, turn: turn.id };
        });
        const [first] = yield* Effect.replicateEffect(
          Effect.tap(start, () => computer.openSeat),
          LINK_MAX_TURNS,
        );
        assert(first !== undefined);
        const beyond = yield* start;
        const last = yield* start;
        yield* lastState(beyond.conversation, "Waiting");
        const full = yield* lastState(last.conversation, "Waiting");
        const isFull = (record: typeof full) => {
          const state = record.turns.at(-1)?.state;
          return state?._tag === "Waiting" && state.full === true;
        };
        assert.isTrue(isFull(full), "the turn waits for a place, and not for a connection");
        const since = (record: typeof full) => {
          const state = record.turns.at(-1)?.state;
          return state?._tag === "Waiting" ? state.since : undefined;
        };
        const seats = () => computer.sent.filter((tag) => tag === "OpenSeat").length;
        assert.strictEqual(seats(), LINK_MAX_TURNS, "the computer hears of no turn that waits");

        yield* service.cancel(first.conversation, first.turn, grace.login);
        yield* computer.answer("Hi", 10);
        yield* computer.answer("Hi", 10);
        yield* lastState(beyond.conversation, "Succeeded");
        yield* lastState(last.conversation, "Succeeded");
        assert.strictEqual(seats(), LINK_MAX_TURNS + 2);

        // The canceled turn's place fills again, and then the computer goes away.
        yield* Effect.tap(start, () => computer.openSeat);
        const cut = yield* start;
        const waited = yield* lastState(cut.conversation, "Waiting");
        assert.isTrue(isFull(waited));
        yield* computer.disconnect;
        const offline = yield* until(cut.conversation, (turns) => {
          const state = turns.at(-1)?.state;
          return state?._tag === "Waiting" && state.full !== true;
        });
        assert.deepStrictEqual(since(offline), since(waited), "it waits since the same time");
      }).pipe(asOperator, Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  it.live("starts all of the turns that waited for a computer, as places become free", () =>
    Effect.gen(function* () {
      const store = yield* memoryStore;
      const { layer } = yield* conversations(store, { scripts: [] });
      yield* Effect.gen(function* () {
        const service = yield* Conversations;
        yield* register(ada);
        const waiting = yield* Effect.replicateEffect(
          service.start(
            {
              ...request("Hello"),
              anchor: Option.none(),
              message: { ...message("Hello"), ...onLaptop },
            },
            as(ada),
          ),
          LINK_MAX_TURNS + 4,
        );
        for (const { conversation } of waiting) yield* lastState(conversation.id, "Waiting");
        const computer = yield* connect(ada);
        for (const count of [LINK_MAX_TURNS, 4]) {
          const seats = yield* Effect.replicateEffect(computer.take("OpenSeat"), count);
          for (const seat of seats) yield* computer.accept(seat);
          for (const seat of seats) yield* computer.reply(seat, "Hi", 10);
        }
        for (const { conversation } of waiting) yield* lastState(conversation.id, "Succeeded");
      }).pipe(asOperator, Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  it.live("keeps a bounded number of a turn's events while the store is slow", () =>
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>();
      const memory = yield* memoryStore;
      const store = Layer.effect(
        ConversationStore,
        Effect.map(ConversationStore, (conversationStore) => ({
          ...conversationStore,
          append: (...events: Parameters<typeof conversationStore.append>) =>
            Effect.andThen(Deferred.await(release), conversationStore.append(...events)),
        })),
      ).pipe(Layer.provideMerge(memory));
      const { layer } = yield* conversations(store, { scripts: [] });
      yield* Effect.gen(function* () {
        const service = yield* Conversations;
        const computer = yield* connect(ada);
        yield* service.start(
          { ...request("Hello"), message: { ...message("Hello"), ...onLaptop } },
          as(ada),
        );
        const { seat } = yield* computer.openSeat;
        let accepted = 0;
        const flood = yield* Effect.forEach(
          Array.from({ length: 1_000 }, (_, index) => index),
          (index) =>
            computer
              .say({
                _tag: "TurnEmitted",
                turn: seat.turn,
                event: textOf(seat.session, `Line ${index}`),
              })
              .pipe(Effect.tap(() => Effect.sync(() => accepted++))),
          { discard: true },
        ).pipe(Effect.forkScoped);
        yield* Effect.sleep("200 millis");
        assert.isAbove(accepted, 1);
        assert.isBelow(accepted, 200, "the events wait on the computer, not in memory here");
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(flood).pipe(Effect.timeout("5 seconds"));
      }).pipe(asOperator, Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  it.live("holds the link back while the instance stores a turn's events", () =>
    Effect.gen(function* () {
      const store = yield* memoryStore;
      const { layer } = yield* conversations(store, { scripts: [] });
      yield* Effect.gen(function* () {
        // The instance never finishes storing the first event.
        const computers = yield* Computers;
        const computer = yield* connect(ada);
        const testScope = yield* Effect.scope;
        const turnScope = yield* Scope.fork(testScope);
        const { emit } = yield* runTurn(computer, [], () => Effect.never).pipe(
          Scope.provide(turnScope),
        );
        let accepted = 0;
        const flood = yield* Effect.forEach(
          Array.from({ length: 1_000 }, (_, index) => index),
          (index) => Effect.tap(emit(`Line ${index}`), () => Effect.sync(() => accepted++)),
          { discard: true },
        ).pipe(Effect.forkScoped);
        yield* Effect.sleep("200 millis");
        assert.isAbove(accepted, 1);
        assert.isBelow(accepted, 100, "the instance keeps a bounded number of messages");
        yield* Scope.close(turnScope, Exit.void);
        yield* Fiber.join(flood).pipe(Effect.timeout("2 seconds"));
        yield* computer.say({ _tag: "HarnessesChecked", harnesses: [reportOf("API key")] });
        const { computer: stored } = yield* computers.get(ada.id, laptop);
        assert.deepStrictEqual(stored.harnesses, [reportOf("API key")], "the link goes on");
      }).pipe(asOperator, Effect.provide(layer));
    }).pipe(Effect.scoped),
  );
});
