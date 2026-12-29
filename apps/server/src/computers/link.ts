import {
  decodeComputerFrame,
  type InstanceMessage,
  LINK_PING_MILLIS,
  LINK_SILENCE_MILLIS,
  protocolMismatch,
} from "@usine/api/computer/link";
import { Unavailable } from "@usine/api/errors";
import { apiError } from "@usine/api/messages";
import { Computers, type LinkFrame, linkFrame } from "@usine/orchestrator/computers";
import { Clock, Duration, Effect, Option, Ref } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { Socket } from "effect/socket";
import type { Authentication } from "../auth/authentication.ts";
import { secretOf } from "../auth/cookies.ts";
import type { Member } from "../auth/model.ts";
import { linkAccess, stillAdmitted } from "./access.ts";

/** How long a computer has to say `Hello` after its link opens. */
const HELLO_TIMEOUT = Duration.seconds(30);

/** The WebSocket close codes of a link, from the range that applications define. */
const CLOSE = { protocol: 4000, ended: 4001, unreadable: 4002, silent: 4003, credential: 4004 };

/** The standard close code of a server that goes away, after which the computer connects again. */
const GOING_AWAY = 1001;
const STOPPING = "The instance stops";

const NOT_ADMITTED = "The token didn't pass its check";

/** Speaks the link protocol with the computer of `member` on `socket` until either side closes. */
const converse = Effect.fn("ComputerLink.converse")(
  function* (
    computers: Computers["Service"],
    socket: Socket.Socket,
    { member, admitted }: { readonly member: Member; readonly admitted: Effect.Effect<boolean> },
  ) {
    yield* Effect.annotateCurrentSpan({ member: member.id });
    const pull = yield* Socket.readerString(socket);
    const { write } = yield* socket.writer;
    const sendFrame = ({ message, text }: LinkFrame) =>
      write(text).pipe(
        Effect.catchTag("SocketError", (error) =>
          Effect.logInfo("A closed computer link dropped a message", {
            member: member.id,
            message: message._tag,
            turn: "turn" in message ? message.turn : undefined,
            error: error.message,
          }),
        ),
      );
    const send = (message: InstanceMessage) => Effect.flatMap(linkFrame(message), sendFrame);
    const close = (code: number, reason: string) =>
      write(new Socket.CloseEvent(code, reason)).pipe(
        Effect.tapError((error) =>
          Effect.logInfo("A computer link was already closed", {
            member: member.id,
            code,
            reason,
            error: error.message,
          }),
        ),
        Effect.ignore,
      );

    const [first, ...rest] = yield* Effect.timeout(pull, HELLO_TIMEOUT);
    const mismatch = protocolMismatch(first);
    if (Option.isSome(mismatch)) {
      yield* Effect.logWarning("Closed a computer link of another protocol version", {
        member: member.id,
        update: mismatch.value.update,
      });
      yield* send(mismatch.value);
      return yield* close(CLOSE.protocol, "Protocol mismatch");
    }
    const hello = yield* decodeComputerFrame(first).pipe(
      Effect.tapError(() => close(CLOSE.unreadable, "Unreadable message")),
    );
    if (hello._tag !== "Hello") return yield* close(CLOSE.unreadable, "Expected Hello");
    yield* Effect.annotateCurrentSpan({ computer: hello.computer });
    const link = yield* computers.connect(member.id, hello, { send: sendFrame, admitted }).pipe(
      Effect.tapErrorTag("ComputerRemoved", () =>
        Effect.andThen(
          send({ _tag: "LinkEnded", reason: "removed" }),
          close(CLOSE.ended, "Removed computer"),
        ),
      ),
      Effect.tapErrorTag("TooManyComputers", () =>
        Effect.andThen(
          send({ _tag: "LinkEnded", reason: "limit" }),
          close(CLOSE.ended, "Too many computers"),
        ),
      ),
      Effect.tapErrorTag("InstanceStopping", () => close(GOING_AWAY, STOPPING)),
    );
    yield* send({ _tag: "Welcome", name: link.name });

    const welcomedAt = yield* Clock.currentTimeMillis;
    // `None` while the link handles frames, which can wait for a turn that has many: the computer
    // isn't silent then.
    const heardAt = yield* Ref.make(Option.some(welcomedAt));
    const receive = Effect.fnUntraced(
      function* (frames: ReadonlyArray<string>) {
        yield* Ref.set(heardAt, Option.none());
        for (const frame of frames) {
          const message = yield* decodeComputerFrame(frame);
          yield* link.receive(message, Buffer.byteLength(frame));
        }
        const now = yield* Clock.currentTimeMillis;
        yield* Ref.set(heardAt, Option.some(now));
      },
      Effect.tapErrorTag("SchemaError", () => close(CLOSE.unreadable, "Unreadable message")),
    );
    const incoming = receive(rest).pipe(
      Effect.andThen(Effect.forever(Effect.flatMap(pull, receive))),
    );
    const watch = Effect.gen(function* () {
      while (true) {
        yield* Effect.sleep(Duration.millis(LINK_PING_MILLIS));
        const now = yield* Clock.currentTimeMillis;
        const heard = yield* Ref.get(heardAt);
        if (Option.exists(heard, (at) => now - at > LINK_SILENCE_MILLIS)) {
          yield* Effect.logWarning("Closed a computer link that went silent", {
            member: member.id,
            computer: hello.computer,
          });
          return yield* close(CLOSE.silent, "No message in time");
        }
        if (!(yield* admitted)) {
          yield* Effect.logWarning("Closed a computer link whose token didn't pass its check", {
            member: member.id,
            computer: hello.computer,
          });
          return yield* close(CLOSE.credential, NOT_ADMITTED);
        }
        yield* send({ _tag: "Ping" });
      }
    });
    const ended = Effect.gen(function* () {
      const reason = yield* link.ended;
      // The computer asks why over HTTPS, as for a link that the instance refuses to open.
      if (reason === "unauthorized") return yield* close(CLOSE.credential, NOT_ADMITTED);
      if (reason === "stopped") return yield* close(GOING_AWAY, STOPPING);
      yield* send({ _tag: "LinkEnded", reason });
      yield* close(CLOSE.ended, reason);
    });
    yield* Effect.raceFirst(Effect.raceFirst(incoming, ended), watch);
  },
  Effect.scoped,
  // `Computers.connect` logged the refusal, and the link closed with its own code.
  Effect.catchTag("InstanceStopping", () => Effect.void),
  Effect.catch((error) =>
    error._tag === "SocketError"
      ? Effect.logInfo("A computer's link closed", { reason: error.message })
      : Effect.logWarning("A computer's link ended with an error", {
          errorTag: error._tag,
          message: error.message,
        }),
  ),
);

/**
 * Serves the link of a member's computer on the current request, which it upgrades to a WebSocket,
 * until either side closes it. The computer speaks first. The instance checks the token again with
 * each ping and before each turn. A computer loses its link when its token was revoked or no longer
 * has all of its member's access, and when the check can't finish.
 */
export const serveLink = Effect.fn("ComputerLink.serve")(function* (
  authentication: Authentication["Service"],
  operation: string,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const member = yield* linkAccess(authentication, operation);
  const computers = yield* Effect.serviceOption(Computers);
  if (Option.isNone(computers))
    return yield* apiError(Unavailable, { feature: "operator_actions" });
  if (request.headers["upgrade"]?.toLowerCase() !== "websocket")
    return HttpServerResponse.empty({ status: 426, headers: { upgrade: "websocket" } });
  const socket = yield* request.upgrade;
  yield* converse(computers.value, socket, {
    member,
    admitted: stillAdmitted(authentication, secretOf(request), operation),
  });
  return HttpServerResponse.empty();
});
