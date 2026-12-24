// @module-tag timing
import { NodeServices, NodeWS } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { catalog } from "@usine/agents/harness";
import { Harnesses } from "@usine/agents/harness/registry";
import {
  type ComputerMessage,
  decodeComputerFrame,
  encodeInstanceFrame,
  LINK_MAX_TURNS,
  LINK_PATH,
  LINK_PING_MILLIS,
  type TurnRequest,
} from "@usine/api/computer/link";
import { AgentSessionId } from "@usine/core/agent/session";
import { ComputerName } from "@usine/core/computer";
import {
  Attachment,
  AttachmentId,
  ConversationId,
  MAX_ATTACHMENT_BYTES,
  TurnId,
} from "@usine/core/conversation";
import {
  Duration,
  Effect,
  Fiber,
  Layer,
  Option,
  Queue,
  Redacted,
  type Scope,
  Stream,
} from "effect";
import { FetchHttpClient, HttpServerRequest, HttpServerResponse } from "effect/http";
import { Socket } from "effect/socket";
import { TestClock } from "effect/testing";
import { dataFolder } from "../../src/computer/cli.ts";
import { instanceAt } from "../../src/computer/instance.ts";
import { keepLinked } from "../../src/computer/link.ts";
import { linkTurns, type TurnPlace } from "../../src/computer/turns.ts";
import { ServerOrigin } from "../../src/deployment.ts";
import { brain, laptopId, localServer, repository, revision } from "./fixture.ts";

const platform = Effect.provide([
  NodeServices.layer,
  FetchHttpClient.layer,
  NodeWS.layerWebSocketConstructor,
  Layer.mock(Harnesses)({ catalog }),
]);
const token = Redacted.make("the-token");

/** Answers each request with `handler` on a local port, and returns the server's origin. */
const listen = Effect.fn(function* (
  handler: Effect.Effect<
    HttpServerResponse.HttpServerResponse,
    never,
    HttpServerRequest.HttpServerRequest | Scope.Scope
  >,
) {
  const { server, origin } = yield* localServer;
  yield* server.serve(handler);
  return ServerOrigin.make(origin);
});

/** A computer whose turns wait for a check that never ends; `checks` counts them. */
const waitingPlace = (checks: Array<string>, inspect: TurnPlace["seats"]["inspect"]) =>
  ({
    seats: {
      inspect,
      brainUnavailable: ({ model }) =>
        Effect.suspend(() => {
          checks.push(model);
          return Effect.never;
        }),
      open: () => Effect.die("No turn passes its check"),
    },
    downloads: { hold: () => Effect.die("No turn passes its check") },
    instance: { attachment: () => Effect.die("No turn passes its check") },
  }) satisfies TurnPlace;

describe("the turns of a computer", () => {
  const openSeat = (id: string): TurnRequest => ({
    _tag: "OpenSeat",
    turn: TurnId.make(id),
    conversation: ConversationId.make(`conversation-${id}`),
    session: AgentSessionId.make(`conversation-${id}`),
    brain,
    sources: [],
    attachments: [],
    saved: Option.none(),
  });

  it.live("open once each, and only as many at once as the computer runs", () =>
    Effect.gen(function* () {
      const checks: Array<string> = [];
      const sent = yield* Queue.unbounded<ComputerMessage>();
      const { receive } = yield* linkTurns(waitingPlace(checks, Effect.succeed([])), (message) =>
        Effect.asVoid(Queue.offer(sent, message)),
      );
      const ids = Array.from({ length: LINK_MAX_TURNS }, (_, index) => `turn-${index}`);
      yield* Effect.forEach(ids, (id) => receive(openSeat(id)));
      yield* receive(openSeat("turn-0"));
      yield* receive(openSeat("one-more"));
      const refused = yield* Queue.take(sent);
      assert(refused._tag === "SeatRefused");
      assert.strictEqual(refused.turn, TurnId.make("one-more"));
      assert.lengthOf(checks, LINK_MAX_TURNS, "the second request for turn-0 starts nothing");

      yield* receive({ _tag: "CloseSeat", turn: TurnId.make("turn-0") });
      yield* Effect.sleep("10 millis");
      yield* receive(openSeat("later"));
      yield* Effect.sleep("10 millis");
      assert.lengthOf(checks, LINK_MAX_TURNS + 1, "a closed turn makes room for another");
      const more = yield* Queue.size(sent);
      assert.strictEqual(more, 0);
    }).pipe(Effect.scoped, platform),
  );
});

describe("the link that a computer opens", () => {
  it.effect("says hello as soon as it opens, and opens again after the instance goes silent", () =>
    Effect.gen(function* () {
      const heard = yield* Queue.unbounded<ComputerMessage>();
      const origin = yield* listen(
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          if (request.headers["upgrade"] === undefined)
            return HttpServerResponse.empty({ status: 426 });
          const socket = yield* Effect.orDie(request.upgrade);
          const pull = yield* Socket.readerString(socket);
          const { write } = yield* socket.writer;
          const welcome = yield* encodeInstanceFrame({
            _tag: "Welcome",
            name: ComputerName.make("Laptop"),
          });
          // Welcomes the computer, and never answers again.
          const read = Effect.gen(function* () {
            for (const frame of yield* pull) {
              const message = yield* decodeComputerFrame(frame);
              yield* Queue.offer(heard, message);
              if (message._tag === "Hello") yield* write(welcome);
            }
          });
          return yield* Effect.forever(read);
        }).pipe(Effect.orElseSucceed(() => HttpServerResponse.empty())),
      );
      const instance = yield* instanceAt(origin, token);
      // Longer than an instance waits for `Hello`.
      const inspect = Effect.as(Effect.sleep("40 seconds"), []);
      const linked = yield* keepLinked(
        { origin, token, id: laptopId, name: ComputerName.make("Laptop"), version: "0.0.0-test" },
        waitingPlace([], inspect),
        instance,
      ).pipe(Effect.forkScoped);
      const next = (tag: ComputerMessage["_tag"]) =>
        Queue.take(heard).pipe(Effect.repeat({ until: ({ _tag }) => _tag === tag }));
      yield* TestClock.adjust("39 seconds");
      yield* TestClock.withLive(Effect.sleep("100 millis"));
      const early = yield* Queue.size(heard);
      assert.strictEqual(early, 0);
      yield* TestClock.adjust("1 second");
      yield* next("Hello");
      for (let ping = 0; ping < 4; ping += 1) {
        yield* next("Ping");
        yield* TestClock.adjust(Duration.millis(LINK_PING_MILLIS));
      }
      const again = yield* next("Hello").pipe(Effect.forkScoped);
      yield* TestClock.adjust("10 seconds").pipe(
        Effect.andThen(TestClock.withLive(Effect.sleep("10 millis"))),
        Effect.repeat({ until: () => again.pollUnsafe() !== undefined }),
      );
      yield* Fiber.interrupt(linked);
    }).pipe(Effect.scoped, platform),
  );
});

describe("the requests of a computer to its instance", () => {
  const conversation = ConversationId.make("conversation-1");
  const note = Attachment.make({
    id: AttachmentId.make("11111111-1111-4111-8111-111111111111"),
    name: "note.txt",
    mediaType: "text/plain",
    size: 1,
  });
  const refusal = { code: "auth.unauthenticated", message: "Sign in to continue." };

  it.live("never follow a redirect to another origin", () =>
    Effect.gen(function* () {
      const reached: Array<string> = [];
      const other = yield* listen(
        Effect.gen(function* () {
          const { url } = yield* HttpServerRequest.HttpServerRequest;
          reached.push(url);
          return HttpServerResponse.jsonUnsafe(refusal, { status: url === LINK_PATH ? 403 : 200 });
        }),
      );
      const origin = yield* listen(
        Effect.gen(function* () {
          const { url } = yield* HttpServerRequest.HttpServerRequest;
          return HttpServerResponse.redirect(`${other}${url}`, { status: 307 });
        }),
      );
      const instance = yield* instanceAt(origin, token);
      const reason = yield* instance.refusal;
      assert.isTrue(Option.isNone(reason), "another origin can't refuse for the instance");
      const attachment = yield* Effect.flip(instance.attachment(conversation, note));
      assert.include(attachment.message, "307");
      const source = yield* instance
        .sources(laptopId)(repository, revision)
        .pipe(Stream.runDrain, Effect.flip);
      assert.include(source.message, "307");
      assert.isEmpty(reached);
    }).pipe(Effect.scoped, platform),
  );

  it.live("read a refusal, and no answer larger than an instance sends", () =>
    Effect.gen(function* () {
      const padding = "x".repeat(2 * MAX_ATTACHMENT_BYTES);
      const answers = [refusal, { ...refusal, padding }];
      const origin = yield* listen(
        Effect.sync(() => HttpServerResponse.jsonUnsafe(answers.shift(), { status: 403 })),
      );
      const instance = yield* instanceAt(origin, token);
      const read = yield* instance.refusal;
      assert.deepStrictEqual(read, Option.some(refusal.message));
      const oversized = yield* instance.refusal;
      assert.isTrue(Option.isNone(oversized));
    }).pipe(Effect.scoped, platform),
  );
});

it("keeps the files of each instance in its own folder", () => {
  const origins = ["http://localhost:7443", "https://localhost:7443", "https://localhost_7443"];
  const folders = origins.map((origin) => dataFolder("/home/ada", ServerOrigin.make(origin)));
  assert.strictEqual(new Set(folders).size, origins.length);
  for (const folder of folders) assert.match(folder, /^\/home\/ada\/\.usine\/computer\/[^/]+$/u);
});
