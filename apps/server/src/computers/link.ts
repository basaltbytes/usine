import {
  ComputerFrame,
  InstanceFrame,
  type InstanceMessage,
  LINK_PING_MILLIS,
  LINK_SILENCE_MILLIS,
  protocolMismatch,
} from "@usine/api/computer/link";
import { Unavailable } from "@usine/api/errors";
import { apiError } from "@usine/api/messages";
import { Computers } from "@usine/orchestrator/computers";
import { Clock, Duration, Effect, Option, Ref, Schema } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { Socket } from "effect/socket";
import type { Access, Authentication } from "../auth/authentication.ts";
import { secretOf } from "../auth/cookies.ts";
import type { InstanceToken, Member } from "../auth/model.ts";
import { linkAccess, sameToken } from "./access.ts";

const decodeFrame = Schema.decodeEffect(ComputerFrame);
const encodeFrame = Schema.encodeEffect(InstanceFrame);

/** How long a computer has to say `Hello` after its link opens. */
const HELLO_TIMEOUT = Duration.seconds(30);

/** The WebSocket close codes of a link, from the range that applications define. */
const CLOSE = { protocol: 4000, ended: 4001, unreadable: 4002, silent: 4003, credential: 4004 };

/** Whether the link's token still opens it. A store that can't answer doesn't end the link. */
const stillAdmitted = (
  authenticate: ReturnType<Authentication["Service"]["authenticate"]>,
  token: InstanceToken,
) =>
  authenticate.pipe(
    Effect.map((access: Access) => sameToken(access, token)),
    Effect.catch(({ code }) => Effect.succeed(code === "usine.store_failed")),
  );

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
    const send = (message: InstanceMessage) =>
      encodeFrame(message).pipe(
        Effect.orDie,
        Effect.flatMap(write),
        Effect.catchTag("SocketError", (error) =>
          Effect.logDebug("A closed computer link dropped a message", {
            message: message._tag,
            error: error.message,
          }),
        ),
      );
    const close = (code: number, reason: string) =>
      Effect.ignore(write(new Socket.CloseEvent(code, reason)));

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
    const hello = yield* decodeFrame(first).pipe(
      Effect.tapError(() => close(CLOSE.unreadable, "Unreadable message")),
    );
    if (hello._tag !== "Hello") return yield* close(CLOSE.unreadable, "Expected Hello");
    yield* Effect.annotateCurrentSpan({ computer: hello.computer });
    const link = yield* computers.connect(member.id, hello, send);
    yield* send({ _tag: "Welcome", name: link.name });

    const welcomedAt = yield* Clock.currentTimeMillis;
    const heardAt = yield* Ref.make(welcomedAt);
    const receive = Effect.fnUntraced(
      function* (frames: ReadonlyArray<string>) {
        const now = yield* Clock.currentTimeMillis;
        yield* Ref.set(heardAt, now);
        for (const frame of frames) {
          const message = yield* decodeFrame(frame);
          yield* link.receive(message);
        }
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
        if (now - (yield* Ref.get(heardAt)) > LINK_SILENCE_MILLIS) {
          yield* Effect.logWarning("Closed a computer link that went silent", {
            member: member.id,
            computer: hello.computer,
          });
          return yield* close(CLOSE.silent, "No message in time");
        }
        if (!(yield* admitted)) {
          yield* Effect.logWarning("Closed a computer link whose token was revoked or changed", {
            member: member.id,
            computer: hello.computer,
          });
          return yield* close(CLOSE.credential, "The token was revoked or changed");
        }
        yield* send({ _tag: "Ping" });
      }
    });
    const ended = Effect.gen(function* () {
      const reason = yield* link.ended;
      yield* send({ _tag: "LinkEnded", reason });
      yield* close(CLOSE.ended, reason);
    });
    yield* Effect.raceFirst(Effect.raceFirst(incoming, ended), watch);
  },
  Effect.scoped,
  Effect.catch((error) =>
    error._tag === "SocketError"
      ? Effect.logDebug("A computer's link closed", { reason: error.message })
      : Effect.logWarning("A computer's link ended with an error", {
          errorTag: error._tag,
          message: error.message,
        }),
  ),
);

/**
 * Serves the link of a member's computer on the current request, which it upgrades to a WebSocket,
 * until either side closes it. The computer speaks first. The instance checks the token again with
 * each ping, so a computer whose token was revoked or changed loses its link.
 */
export const serveLink = Effect.fn("ComputerLink.serve")(function* (
  authentication: Authentication["Service"],
  operation: string,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const { member, token } = yield* linkAccess(authentication, operation);
  const computers = yield* Effect.serviceOption(Computers);
  if (Option.isNone(computers))
    return yield* apiError(Unavailable, { feature: "operator_actions" });
  if (request.headers["upgrade"]?.toLowerCase() !== "websocket")
    return HttpServerResponse.empty({ status: 426, headers: { upgrade: "websocket" } });
  const socket = yield* request.upgrade;
  const authenticate = authentication.authenticate(secretOf(request));
  yield* converse(computers.value, socket, {
    member,
    admitted: stillAdmitted(authenticate, token),
  });
  return HttpServerResponse.empty();
});
