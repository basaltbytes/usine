import { assert, describe, it } from "@effect/vitest";
import {
  type ComputerMessage,
  type InstanceMessage,
  LINK_MAX_CALLS,
  LINK_MAX_TURN_BYTES,
  LINK_PROTOCOL,
} from "@usine/api/computer/link";
import {
  type GitHubUserId,
  InstanceScope,
  PermissionGrant,
  permits,
  RequestPermissions,
} from "@usine/core/access";
import { Harness, ModelId } from "@usine/core/agent/brain";
import {
  AgentSessionId,
  HarnessSession,
  HarnessSessionId,
  RoleSession,
  SessionStarted,
  SessionTokensUpdated,
  TextOutput,
  TokenCount,
} from "@usine/core/agent/session";
import { supervisor, supervisorAgent } from "@usine/agents/harness";
import {
  type HostTool,
  SeatRequest,
  type SupervisorPlacementService,
  SupervisorTurn,
  SupervisorUnavailable,
} from "@usine/agents/supervisor";
import {
  ComputerId,
  ComputerName,
  HarnessReport,
  instancePlace,
  SignInLabel,
} from "@usine/core/computer";
import { ConversationId, TurnId, type TurnMember } from "@usine/core/conversation";
import { CommitSha } from "@usine/core/repository";
import { DateTime, Deferred, Effect, Exit, Fiber, Layer, Option, Queue, Ref, Scope } from "effect";
import { Computers } from "../../src/computers/computers.ts";
import { memoryComputerStoreLayer } from "../../src/computers/memory.ts";
import { computerPlacement } from "../../src/computers/placement.ts";
import { ComputerStore, ComputerStoreError, type Sighting } from "../../src/computers/store.ts";
import type { ConversationRecord } from "../../src/conversation/model.ts";
import { Conversations } from "../../src/conversation/conversations.ts";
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
import { conversationInstance } from "./events/fixture.ts";
import { available, brain, script, scriptedHarness } from "./harness.ts";

const laptop = ComputerId.make("laptop");
const asOperator = Effect.provideService(RequestPermissions, operator);
const onLaptop = { place: { _tag: "Computer" as const, computer: laptop, brain } };

const reportOf = (signIn: string) =>
  HarnessReport.make({
    harness: brain.harness,
    found: true,
    version: Option.some("2.4.0"),
    minimumVersion: "2.1.0",
    meetsMinimum: true,
    signedIn: true,
    signIn: Option.some(SignInLabel.make(signIn)),
    models: [],
  });

type Requests = {
  [Tag in InstanceMessage["_tag"]]: Extract<InstanceMessage, { readonly _tag: Tag }>;
};

/**
 * Connects a computer of `member` that says only what the test has it say. `take` returns the next
 * message of a kind that the instance sent, and `disconnect` closes the link as a crash would.
 */
const connect = (member: TurnMember, admitted: Effect.Effect<boolean> = Effect.succeed(true)) =>
  Effect.gen(function* () {
    const computers = yield* Computers;
    const inbox = yield* Queue.unbounded<InstanceMessage>();
    const scope = yield* Scope.make();
    yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
    const link = yield* computers
      .connect(
        member.id,
        {
          _tag: "Hello",
          protocol: LINK_PROTOCOL,
          version: "0.10.0",
          computer: laptop,
          name: ComputerName.make(`${member.login}-laptop`),
          harnesses: [reportOf("Claude Max")],
        },
        { send: (sent) => Effect.asVoid(Queue.offer(inbox, sent)), admitted },
      )
      .pipe(Scope.provide(scope));
    const say = (said: ComputerMessage, bytes = 100) => link.receive(said, bytes);
    const take = <Tag extends InstanceMessage["_tag"]>(tag: Tag) =>
      Effect.gen(function* () {
        while (true) {
          const sent = yield* Queue.take(inbox);
          if (sent._tag !== tag) continue;
          // SAFETY: the tag of `sent` is `Tag`, which indexes its own message.
          return sent as Requests[Tag];
        }
      }).pipe(Effect.timeout("5 seconds"), Effect.orDie);
    /** Opens the next turn's seat, and returns the turn with what the instance asked for. */
    const openSeat = Effect.gen(function* () {
      const seat = yield* take("OpenSeat");
      yield* say({
        _tag: "SeatOpened",
        turn: seat.turn,
        cwd: "/laptop",
        restored: Option.isSome(seat.saved),
      });
      const run = yield* take("RunTurn");
      return { seat, run };
    });
    const answer = Effect.fn(function* (text: string, tokens: number) {
      const { seat, run } = yield* openSeat;
      const session = RoleSession.make({
        id: seat.session,
        role: supervisor.name,
        agent: supervisorAgent,
        brain: seat.brain,
      });
      const reference = HarnessSession.make({
        id: HarnessSessionId.make("laptop-session"),
        cwd: "/laptop",
      });
      const usage = SessionTokensUpdated.make({ session, totalTokens: TokenCount.make(tokens) });
      yield* say({
        _tag: "TurnEmitted",
        turn: seat.turn,
        event: SessionStarted.make({ session, harnessSession: Option.some(reference) }),
      });
      yield* say({
        _tag: "TurnEmitted",
        turn: seat.turn,
        event: TextOutput.make({ session, text }),
      });
      yield* say({ _tag: "TurnEmitted", turn: seat.turn, event: usage });
      yield* say({
        _tag: "TurnAnswered",
        turn: seat.turn,
        message: text,
        session: reference,
        usage: Option.some(usage),
      });
      return { seat, run };
    });
    return {
      say,
      take,
      openSeat,
      ended: link.ended,
      answer,
      disconnect: Scope.close(scope, Exit.void),
    };
  });

const textOf = (session: AgentSessionId, text: string) =>
  TextOutput.make({
    session: RoleSession.make({
      id: session,
      role: supervisor.name,
      agent: supervisorAgent,
      brain,
    }),
    text,
  });

const lastText = ({ messages }: ConversationRecord) => String(messages.at(-1)?.body);

const lastState = (id: ConversationId, tag: string) =>
  until(id, (turns) => turns.at(-1)?.state._tag === tag);

const register = (member: TurnMember) =>
  Effect.flatMap(connect(member), ({ disconnect }) => disconnect);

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
            usage: Option.none(),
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
          const pi = { ...brain, harness: Harness.make("pi"), model: ModelId.make("openai/gpt-6") };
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
        yield* service.cancel(conversation.id, waiting.id, grace.login);
        const done = yield* lastState(conversation.id, "Succeeded");
        assert.strictEqual(lastText(done), "For Grace");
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

describe("the limits of a turn on a computer", () => {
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
          usage: Option.none(),
        });
        yield* lastState(conversation.id, "Failed");
        yield* service.post(conversation.id, message("Again"), as(ada));
        yield* computer.answer("Hi", 10);
        yield* lastState(conversation.id, "Succeeded");
      }).pipe(asOperator, Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  /** Runs a turn with `tools` on ada's computer, once the computer opened its seat. */
  const runTurn = Effect.fn(function* (
    computer: Effect.Success<ReturnType<typeof connect>>,
    tools: ReadonlyArray<HostTool>,
    observe: () => Effect.Effect<void>,
  ) {
    const computers = yield* Computers;
    const link = yield* Effect.flatMap(computers.link(ada.id, laptop), Effect.fromOption);
    const turn = TurnId.make("turn-1");
    const conversation = ConversationId.make("conversation-1");
    const placement = computerPlacement(link, { id: turn, conversation }, brain);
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
      message: "Hello",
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

describe("a member's computers", () => {
  const expectComputers = (member: GitHubUserId, expected: Array<[string, boolean]>) =>
    Effect.gen(function* () {
      const computers = yield* Computers;
      const all = yield* computers.list(member);
      const listed = all.map(({ computer, connected }) => [String(computer.name), connected]);
      assert.deepStrictEqual(listed, expected);
    });

  it.live("shows whether each is connected, and stays removed after its link closes", () =>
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
        const back = yield* connect(ada);
        yield* back.disconnect;
        yield* expectComputers(ada.id, [["ada-laptop", false]]);
      }).pipe(asOperator, Effect.provide(layer));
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
        yield* Ref.set(failing, false);

        const lost = yield* check;
        yield* computer.disconnect;
        const ended = yield* Fiber.join(lost).pipe(Effect.timeout("2 seconds"));
        assert(ended._tag === "Failure");
        assert.strictEqual(ended.failure._tag, "ComputerNotConnected");
      }).pipe(asOperator, Effect.provide(layer));
    }).pipe(Effect.scoped),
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
          usage: Option.none(),
        });
        yield* computer.take("CloseSeat");
        yield* expectReadable(ada.id, false);
      }).pipe(asOperator, Effect.provide(layer));
    }).pipe(Effect.scoped),
  );
});
