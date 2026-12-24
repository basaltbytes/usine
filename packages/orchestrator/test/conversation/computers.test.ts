import { assert, describe, it } from "@effect/vitest";
import {
  type ComputerMessage,
  type InstanceMessage,
  LINK_PROTOCOL,
} from "@usine/api/computer/link";
import { type GitHubUserId, RequestPermissions } from "@usine/core/access";
import { Harness, ModelId } from "@usine/core/agent/brain";
import {
  HarnessSession,
  HarnessSessionId,
  RoleSession,
  SessionTokensUpdated,
  TextOutput,
  TokenCount,
} from "@usine/core/agent/session";
import { supervisor, supervisorAgent } from "@usine/agents/harness";
import {
  ComputerId,
  ComputerName,
  HarnessReport,
  instancePlace,
  SignInLabel,
} from "@usine/core/computer";
import type { ConversationId, TurnMember } from "@usine/core/conversation";
import { DateTime, Effect, Exit, Option, Queue, Scope } from "effect";
import { Computers } from "../../src/computers/computers.ts";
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
import { brain, script } from "./harness.ts";

const laptop = ComputerId.make("laptop");
const asOperator = Effect.provideService(RequestPermissions, operator);
const onLaptop = { place: { _tag: "Computer" as const, computer: laptop, brain } };

type Requests = {
  [Tag in InstanceMessage["_tag"]]: Extract<InstanceMessage, { readonly _tag: Tag }>;
};

/**
 * Connects a computer of `member` that says only what the test has it say. `take` returns the next
 * message of a kind that the instance sent, and `disconnect` closes the link as a crash would.
 */
const connect = (member: TurnMember) =>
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
          harnesses: [
            HarnessReport.make({
              harness: brain.harness,
              found: true,
              version: Option.some("2.4.0"),
              minimumVersion: "2.1.0",
              meetsMinimum: true,
              signedIn: true,
              signIn: Option.some(SignInLabel.make("Claude Max")),
              models: [],
            }),
          ],
        },
        (sent) => Effect.asVoid(Queue.offer(inbox, sent)),
      )
      .pipe(Scope.provide(scope));
    const say = (said: ComputerMessage) => link.receive(said);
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
      const usage = SessionTokensUpdated.make({ session, totalTokens: TokenCount.make(tokens) });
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
        session: HarnessSession.make({
          id: HarnessSessionId.make("laptop-session"),
          cwd: "/laptop",
        }),
        usage: Option.some(usage),
      });
      return { seat, run };
    });
    return { say, take, openSeat, answer, disconnect: Scope.close(scope, Exit.void) };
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
          ["TextOutput", "SessionTokensUpdated"],
        );

        yield* service.post(id, message("And?"), as(ada));
        const second = yield* computer.answer("Again", 60);
        const saved = Option.getOrThrow(second.seat.saved);
        assert.deepStrictEqual([saved.id, saved.cwd], ["laptop-session", "/laptop"]);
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
        const back = yield* connect(ada);
        yield* back.disconnect;
        yield* expectComputers(ada.id, [["ada-laptop", false]]);
      }).pipe(asOperator, Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  it.live("reads the sources of an open turn only, and only for that computer's member", () =>
    Effect.gen(function* () {
      const store = yield* memoryStore;
      const { layer } = yield* conversations(store, { scripts: [] });
      yield* Effect.gen(function* () {
        const service = yield* Conversations;
        const computers = yield* Computers;
        const computer = yield* connect(ada);
        yield* service.start(
          { ...request("Hello"), message: { ...message("Hello"), ...onLaptop } },
          as(ada),
        );
        const { seat } = yield* computer.openSeat;
        const [source] = seat.sources;
        assert(source !== undefined);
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
