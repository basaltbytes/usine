import {
  type ComputerMessage,
  type InstanceMessage,
  LINK_PROTOCOL,
} from "@usine/api/computer/link";
import { supervisor, supervisorAgent } from "@usine/agents/harness";
import { RequestPermissions } from "@usine/core/access";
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
import { ModelId } from "@usine/core/agent/brain";
import {
  ComputerId,
  ComputerName,
  HarnessReport,
  OfferedModel,
  RanOn,
  SignInLabel,
} from "@usine/core/computer";
import type { ConversationId, TurnMember } from "@usine/core/conversation";
import { Effect, Exit, Option, Queue, Scope } from "effect";
import { Computers } from "../../src/computers/computers.ts";
import type { ConversationRecord } from "../../src/conversation/model.ts";
import { grace, operator, until } from "../conversation/fixture.ts";
import { brain } from "../conversation/harness.ts";

export const laptop = ComputerId.make("laptop");
export const asOperator = Effect.provideService(RequestPermissions, operator);
export const onLaptop = { place: { _tag: "Computer" as const, computer: laptop, brain } };

export const reportOf = (signIn: string) =>
  HarnessReport.make({
    harness: brain.harness,
    found: true,
    version: Option.some("2.4.0"),
    minimumVersion: "2.1.0",
    meetsMinimum: true,
    signedIn: true,
    signIn: Option.some(SignInLabel.make(signIn)),
    problem: Option.none(),
    models: [OfferedModel.make({ id: ModelId.make("claude-opus-5-6"), label: "Opus 5.6" })],
  });

type Requests = {
  [Tag in InstanceMessage["_tag"]]: Extract<InstanceMessage, { readonly _tag: Tag }>;
};

/**
 * Connects a computer of `member` that says only what the test has it say. `take` returns the next
 * message of a kind that the instance sent, and `disconnect` closes the link as a crash would. It
 * keeps to none of the limits of a computer.
 */
export const connect = (
  member: TurnMember,
  admitted: Effect.Effect<boolean> = Effect.succeed(true),
  { id = laptop, report = reportOf("Claude Max") } = {},
) =>
  Effect.gen(function* () {
    const computers = yield* Computers;
    const inbox = yield* Queue.unbounded<InstanceMessage>();
    const sent: Array<InstanceMessage["_tag"]> = [];
    const scope = yield* Scope.make();
    yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
    const link = yield* computers
      .connect(
        member.id,
        {
          _tag: "Hello",
          protocol: LINK_PROTOCOL,
          version: "0.10.0",
          computer: id,
          name: ComputerName.make(`${member.login}-laptop`),
          harnesses: [report],
        },
        {
          send: ({ message }) => {
            sent.push(message._tag);
            return Effect.asVoid(Queue.offer(inbox, message));
          },
          admitted,
        },
      )
      .pipe(Scope.provide(scope));
    const say = (said: ComputerMessage, bytes = 100) => link.receive(said, bytes);
    const take = <Tag extends InstanceMessage["_tag"]>(tag: Tag) =>
      Effect.gen(function* () {
        while (true) {
          const message = yield* Queue.take(inbox);
          if (message._tag !== tag) continue;
          // SAFETY: the tag of `message` is `Tag`, which indexes its own message.
          return message as Requests[Tag];
        }
      }).pipe(Effect.timeout("5 seconds"), Effect.orDie);
    /** Opens the turn's `seat`, and returns it with what the instance asked for. */
    const accept = Effect.fn(function* (seat: Requests["OpenSeat"]) {
      yield* say({
        _tag: "SeatOpened",
        turn: seat.turn,
        cwd: "/laptop",
        restored: Option.isSome(seat.saved),
      });
      const run = yield* take("RunTurn");
      return { seat, run };
    });
    const openSeat = Effect.flatMap(take("OpenSeat"), accept);
    /** Answers the turn of `seat` with `text`. */
    const reply = Effect.fn(function* (seat: Requests["OpenSeat"], text: string, tokens: number) {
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
      // The instance writes where a turn ran itself, whatever its computer says.
      const elsewhere = RanOn.make({
        place: "computer",
        computer: Option.some(ComputerName.make("another")),
        member: grace.login,
        signIn: Option.none(),
      });
      const usage = SessionTokensUpdated.make({
        session,
        totalTokens: TokenCount.make(tokens),
        ranOn: Option.some(elsewhere),
      });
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
      });
    });
    const answer = Effect.fn(function* (text: string, tokens: number) {
      const opened = yield* openSeat;
      yield* reply(opened.seat, text, tokens);
      return opened;
    });
    return {
      say,
      take,
      /** The kind of each message that the instance sent. */
      sent,
      accept,
      openSeat,
      reply,
      ended: link.ended,
      answer,
      disconnect: Scope.close(scope, Exit.void),
    };
  });

export const textOf = (session: AgentSessionId, text: string) =>
  TextOutput.make({
    session: RoleSession.make({
      id: session,
      role: supervisor.name,
      agent: supervisorAgent,
      brain,
    }),
    text,
  });

export const lastText = ({ messages }: ConversationRecord) => String(messages.at(-1)?.body);

export const lastState = (id: ConversationId, tag: string) =>
  until(id, (turns) => turns.at(-1)?.state._tag === tag);

export const register = (member: TurnMember) =>
  Effect.flatMap(connect(member), ({ disconnect }) => disconnect);
