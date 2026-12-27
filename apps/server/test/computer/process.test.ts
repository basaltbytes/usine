// @module-tag timing
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { LocalProcess } from "@usine/agents/child-host";
import { catalog } from "@usine/agents/harness";
import { harnessesLive, type HarnessRuntime } from "@usine/agents/harness/node";
import { Harnesses } from "@usine/agents/harness/registry";
import { WorkingDirectory } from "@usine/agents/runtime";
import { SupervisorSeat } from "@usine/agents/supervisor";
import {
  type ComputerMessage,
  decodeComputerFrame,
  encodeInstanceFrame,
  type InstanceMessage,
  LINK_MAX_CALLS,
  LINK_MAX_FRAME_BYTES,
  LINK_MAX_TURNS,
  LINK_PATH,
  LINK_PING_MILLIS,
  type TurnRequest,
} from "@usine/api/computer/link";
import { AgentSessionId } from "@usine/core/agent/session";
import { ComputerName, HarnessReport, OfferedModel, SignInLabel } from "@usine/core/computer";
import {
  Attachment,
  AttachmentId,
  ConversationId,
  MAX_ATTACHMENT_BYTES,
  TurnId,
} from "@usine/core/conversation";
import { WorkerName } from "@usine/core/worker";
import { hostLoginLockLayer } from "@usine/executor/host-login-lock";
import { makeComputerSeats, makeSourceDownloads } from "@usine/executor/supervisor";
import { ComputerStore, ComputerStoreError } from "@usine/orchestrator/computers";
import { memoryComputerStoreLayer } from "@usine/orchestrator/computers/memory";
import {
  Array as Arr,
  ByteSize,
  Clock,
  ConfigProvider,
  Deferred,
  Duration,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Queue,
  Redacted,
  Ref,
  type Scope,
  Stream,
} from "effect";
import { FetchHttpClient, HttpServerRequest, HttpServerResponse } from "effect/http";
import { Socket } from "effect/socket";
import { TestClock } from "effect/testing";
import { dataFolder, webSocketConstructorLayer } from "../../src/computer/cli.ts";
import { instanceAt } from "../../src/computer/instance.ts";
import { keepLinked } from "../../src/computer/link.ts";
import { linkTurns, type TurnPlace } from "../../src/computer/turns.ts";
import { ServerOrigin } from "../../src/deployment.ts";
import { alice } from "../auth/fixture.ts";
import {
  alpha,
  brain,
  CODEX,
  connected,
  laptopId,
  localServer,
  onLaptop,
  repository,
  revision,
  serve,
  serveWith,
  text,
  until,
  untilState,
} from "./fixture.ts";

const platform = Effect.provide([
  NodeServices.layer,
  FetchHttpClient.layer,
  webSocketConstructorLayer,
  Layer.mock(Harnesses)({ catalog }),
]);
const token = Redacted.make("the-token");
const TIMEOUT = 60_000;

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

/** A computer whose turns wait for a check that never ends, which `checking` runs first. */
const waitingPlace = (
  inspect: TurnPlace["seats"]["inspect"],
  checking: Effect.Effect<unknown> = Effect.void,
) =>
  ({
    seats: {
      inspect,
      brainUnavailable: () => Effect.andThen(checking, Effect.never),
      open: () => Effect.die("No turn passes its check"),
    },
    downloads: { hold: () => Effect.die("No turn passes its check") },
    instance: { attachment: () => Effect.die("No turn passes its check") },
  }) satisfies TurnPlace;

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

describe("the turns of a computer", () => {
  it.live(
    "open once each, wait for a place beyond those that run, and are refused beyond that",
    () =>
      Effect.gen(function* () {
        const checks = yield* Queue.unbounded<"check">();
        const sent = yield* Queue.unbounded<ComputerMessage>();
        const { receive } = yield* linkTurns(
          waitingPlace(Effect.succeed([]), Queue.offer(checks, "check")),
          (message) => Effect.asVoid(Queue.offer(sent, message)),
        );
        const expectNoCheck = Effect.map(Queue.size(checks), (more) => assert.strictEqual(more, 0));
        const ids = Array.from({ length: 2 * LINK_MAX_TURNS }, (_, index) => `turn-${index}`);
        yield* Effect.forEach(ids, (id) => receive(openSeat(id)));
        yield* receive(openSeat("turn-0"));
        yield* receive(openSeat("one-more"));
        const refused = yield* Queue.take(sent);
        assert(refused._tag === "SeatRefused");
        assert.strictEqual(refused.turn, TurnId.make("one-more"));
        yield* Effect.replicateEffect(Queue.take(checks), LINK_MAX_TURNS);
        yield* expectNoCheck;

        // A closed turn makes room for one of the half that waits.
        yield* receive({ _tag: "CloseSeat", turn: TurnId.make("turn-0") });
        yield* Queue.take(checks);
        yield* expectNoCheck;
        const more = yield* Queue.size(sent);
        assert.strictEqual(more, 0);
      }).pipe(Effect.scoped, platform),
  );
});

/** Codex sessions that call their first tool `count` times at once, and never answer. */
const callingRuntime = (count: number): HarnessRuntime => ({
  id: brain.harness,
  open: (_spec, _start, _continuation, tools) => {
    const [tool] = tools === undefined || Effect.isEffect(tools) ? [] : tools.tools;
    if (tool === undefined) return Effect.die("The session has no tool");
    return Effect.replicateEffect(tool.call({}, Option.none()), count, {
      concurrency: "unbounded",
    }).pipe(Effect.andThen(Effect.never));
  },
  complete: () => Effect.die("The turn calls only open"),
  stop: () => Effect.die("The turn calls only open"),
  preflight: () => Effect.die("The turn calls only open"),
});

it.live("a computer forwards only so many tool calls of a turn at once", () =>
  Effect.gen(function* () {
    const seat = SupervisorSeat.make({
      host: LocalProcess.make(),
      placement: "computer",
      worker: WorkerName.make("computer"),
      cwd: WorkingDirectory.make("/conversation"),
      environment: {},
      credential: "host-login",
      restored: false,
    });
    const place = waitingPlace(Effect.succeed([]));
    const sent = yield* Queue.unbounded<ComputerMessage>();
    const { receive } = yield* linkTurns(
      {
        ...place,
        seats: {
          ...place.seats,
          brainUnavailable: () => Effect.succeedNone,
          open: () => Effect.succeed(seat),
        },
      },
      (message) => Effect.asVoid(Queue.offer(sent, message)),
    );
    const turn = TurnId.make("turn-1");
    yield* receive(openSeat(turn));
    const opened = yield* Queue.take(sent);
    assert.strictEqual(opened._tag, "SeatOpened");
    const slow = { name: "slow", description: "Waits", parameters: { type: "object" } };
    yield* receive({
      _tag: "RunTurn",
      turn,
      prompt: "Hello",
      resume: false,
      usage: Option.none(),
      tools: [slow],
    });
    const calls = yield* Effect.replicateEffect(Queue.take(sent), LINK_MAX_CALLS);
    yield* Effect.sleep("50 millis");
    const more = yield* Queue.size(sent);
    assert.strictEqual(more, 0, "the other calls wait on the computer");
    const [first] = calls;
    assert(first?._tag === "ToolCalled");
    yield* receive({ _tag: "ToolReturned", turn, call: first.call, isError: false, text: "done" });
    const next = yield* Queue.take(sent);
    assert.strictEqual(next._tag, "ToolCalled");
  }).pipe(
    Effect.scoped,
    Effect.provide([
      NodeServices.layer,
      Layer.mock(Harnesses)({
        catalog,
        runtime: () => Effect.succeed(callingRuntime(LINK_MAX_CALLS + 1)),
      }),
    ]),
  ),
);

describe("the link that a computer opens", () => {
  it.live("closes on a frame larger than any message", () =>
    Effect.gen(function* () {
      const greeted = yield* Queue.unbounded<ComputerMessage["_tag"]>();
      const origin = yield* listen(
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          if (request.headers["upgrade"] === undefined)
            return HttpServerResponse.empty({ status: 426 });
          const socket = yield* Effect.orDie(request.upgrade);
          const pull = yield* Socket.readerString(socket);
          const { write } = yield* socket.writer;
          const [hello] = yield* pull;
          const { _tag } = yield* decodeComputerFrame(hello);
          yield* Queue.offer(greeted, _tag);
          // A message that the computer could read, if it took the frame.
          const ping = yield* encodeInstanceFrame({ _tag: "Ping" });
          yield* write(ping.padEnd(LINK_MAX_FRAME_BYTES + 1));
          return yield* Effect.forever(pull);
        }).pipe(Effect.orElseSucceed(() => HttpServerResponse.empty())),
      );
      const instance = yield* instanceAt(origin, token);
      yield* keepLinked(
        { origin, token, id: laptopId, name: ComputerName.make("Laptop"), version: "0.0.0-test" },
        waitingPlace(Effect.succeed([])),
        instance,
      ).pipe(Effect.forkScoped);
      yield* Queue.take(greeted);
      const again = yield* Queue.take(greeted).pipe(Effect.timeout("4 seconds"));
      assert.strictEqual(again, "Hello", "the computer closed the link and opened another");
    }).pipe(Effect.scoped, platform),
  );

  /** Runs a link to an instance that answers `Hello` with `answer`, and returns why it ended. */
  const endedBy = Effect.fn(function* (answer: InstanceMessage) {
    const origin = yield* listen(
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const socket = yield* Effect.orDie(request.upgrade);
        const pull = yield* Socket.readerString(socket);
        const { write } = yield* socket.writer;
        yield* pull;
        yield* Effect.flatMap(encodeInstanceFrame(answer), write);
        return yield* Effect.forever(pull);
      }).pipe(Effect.orElseSucceed(() => HttpServerResponse.empty())),
    );
    const instance = yield* instanceAt(origin, token);
    return yield* keepLinked(
      { origin, token, id: laptopId, name: ComputerName.make("Laptop"), version: "0.0.0-test" },
      waitingPlace(Effect.succeed([])),
      instance,
    ).pipe(Effect.flip);
  });

  it.live("ends with what to do when its member has too many computers", () =>
    Effect.gen(function* () {
      const ended = yield* endedBy({ _tag: "LinkEnded", reason: "limit" });
      assert.include(ended.message, "You already have 20 computers on this instance. Remove one");
    }).pipe(Effect.scoped, platform),
  );

  it.live("ends with the side to update when the versions don't match", () =>
    Effect.gen(function* () {
      for (const update of ["computer", "instance"] as const) {
        const ended = yield* endedBy({ _tag: "ProtocolMismatch", update, message: "Update it" });
        assert.strictEqual(ended.reason, `update-${update}`);
      }
    }).pipe(Effect.scoped, platform),
  );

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
        waitingPlace(inspect),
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

describe("the agents that a computer reports", () => {
  const report = (signedIn: boolean) =>
    HarnessReport.make({
      harness: brain.harness,
      found: true,
      version: Option.some("0.177.1"),
      minimumVersion: "0.160.0",
      meetsMinimum: true,
      signedIn,
      signIn: signedIn ? Option.some(SignInLabel.make("ChatGPT Plus")) : Option.none(),
      problem: Option.none(),
      models: signedIn ? [OfferedModel.make({ id: brain.model, label: "GPT-6 Astra" })] : [],
    });
  const link = (origin: ServerOrigin) => ({
    origin,
    token,
    id: laptopId,
    name: ComputerName.make("Laptop"),
    version: "0.0.0-test",
  });

  /** A connection that failed already, so that a test on the `TestClock` waits for no network. */
  const closedSocket: Socket.WebSocketLike = {
    readyState: 3,
    addEventListener: () => {},
    removeEventListener: () => {},
    close: () => {},
    send: () => {},
  };

  // Catches a retry that starts every harness again, and one that sends a report of any age.
  it.effect("are checked every 10 minutes while the instance can't be reached", () =>
    Effect.gen(function* () {
      const origin = ServerOrigin.make("http://127.0.0.1:9");
      const checks = yield* Ref.make<ReadonlyArray<number>>([]);
      const tries = yield* Ref.make(0);
      const inspect = Effect.flatMap(Clock.currentTimeMillis, (now) =>
        Ref.update(checks, (times) => [...times, now]),
      ).pipe(Effect.as([]));
      yield* keepLinked(link(origin), waitingPlace(inspect), {
        refusal: Ref.update(tries, (count) => count + 1).pipe(Effect.as(Option.none())),
      }).pipe(
        Effect.provideService(Socket.WebSocketConstructor, () => closedSocket),
        Effect.forkScoped,
      );
      yield* TestClock.adjust("1 hour");
      const tried = yield* Ref.get(tries);
      assert.isAbove(tried, 60, "the computer goes on trying");
      const times = yield* Ref.get(checks);
      const minutes = Arr.zipWith(times.slice(1), times, (next, last) => (next - last) / 60_000);
      assert.isAtLeast(minutes.length, 3);
      for (const waited of minutes) {
        assert.isAtLeast(waited, 10);
        assert.isAtMost(waited, 10.5, "the first retry after 10 minutes checks them");
      }
    }).pipe(Effect.scoped, platform),
  );

  /**
   * An instance that welcomes the computer, after it refused the first `refusals` connections.
   * `heard` has what the computer says, `refused` runs on each refusal, and `drop` closes the open
   * connection. The instance says `Welcome` with the messages that `greeting` adds.
   */
  const welcoming = Effect.fn(function* (
    refusals: number,
    refused: Effect.Effect<unknown> = Effect.void,
    greeting: (welcome: InstanceMessage) => ReadonlyArray<InstanceMessage> = Arr.of,
  ) {
    const heard = yield* Queue.unbounded<ComputerMessage>();
    const left = yield* Ref.make(refusals);
    const drops = yield* Queue.unbounded<"drop">();
    const origin = yield* listen(
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        if (request.headers["upgrade"] === undefined)
          return HttpServerResponse.empty({ status: 426 });
        if ((yield* Ref.getAndUpdate(left, (count) => count - 1)) > 0) {
          yield* refused;
          return HttpServerResponse.empty({ status: 503 });
        }
        const socket = yield* Effect.orDie(request.upgrade);
        const pull = yield* Socket.readerString(socket);
        const { write } = yield* socket.writer;
        const read = Effect.gen(function* () {
          for (const frame of yield* pull) {
            const message = yield* decodeComputerFrame(frame);
            yield* Queue.offer(heard, message);
            if (message._tag !== "Hello") continue;
            const name = ComputerName.make("Laptop");
            const said = greeting({ _tag: "Welcome", name });
            const frames = yield* Effect.forEach(said, (each) => encodeInstanceFrame(each));
            for (const reply of frames) yield* write(reply);
          }
        });
        const dropped = Queue.take(drops).pipe(
          Effect.andThen(write(new Socket.CloseEvent(4000, "Dropped"))),
        );
        yield* Effect.raceFirst(Effect.forever(read), dropped);
        return HttpServerResponse.empty();
      }).pipe(Effect.orElseSucceed(() => HttpServerResponse.empty())),
    );
    const instance = yield* instanceAt(origin, token);
    /** The next message from the computer with `tag`. */
    const next = (tag: ComputerMessage["_tag"]) =>
      Queue.take(heard).pipe(
        Effect.repeat({ until: ({ _tag }) => _tag === tag }),
        Effect.timeout("10 seconds"),
      );
    return { origin, instance, heard, next, drop: Queue.offer(drops, "drop") };
  });

  // Catches an instance that keeps the report from before the computer was out of reach, and a retry
  // that sends an older report than the last one.
  it.live(
    "are checked again once the link opens after a failure, and the next retry sends that result",
    () =>
      Effect.gen(function* () {
        const signedIn = yield* Ref.make(false);
        const { origin, instance, next, drop } = yield* welcoming(1, Ref.set(signedIn, true));
        const inspect = Effect.map(Ref.get(signedIn), (now) => [report(now)]);
        yield* keepLinked(link(origin), waitingPlace(inspect), instance).pipe(Effect.forkScoped);
        const reported = Effect.map(next("Hello"), (hello) => {
          assert(hello._tag === "Hello");
          return hello.harnesses;
        });
        const first = yield* reported;
        assert.deepStrictEqual(first, [report(false)], "the last report comes at once");
        const checked = yield* reported;
        assert.deepStrictEqual(checked, [report(true)]);
        yield* drop;
        const again = yield* reported;
        assert.deepStrictEqual(again, [report(true)], "the retry has the newer report");
      }).pipe(Effect.scoped, platform),
    TIMEOUT,
  );

  // Catches a first connection that starts each harness twice, and a report without news.
  it.live(
    "are checked once for a first connection, and reported again only when they changed",
    () =>
      Effect.gen(function* () {
        for (const refusals of [0, 1]) {
          const checks = yield* Ref.make(0);
          const { origin, instance, heard, next } = yield* welcoming(refusals);
          const welcomed = yield* Deferred.make<void>();
          const inspect = Ref.update(checks, (count) => count + 1).pipe(Effect.as([report(true)]));
          const linked = yield* keepLinked(
            link(origin),
            waitingPlace(inspect),
            instance,
            ({ _tag }) =>
              _tag === "Connected"
                ? Effect.asVoid(Deferred.succeed(welcomed, undefined))
                : Effect.void,
          ).pipe(Effect.forkScoped);
          yield* next("Hello");
          yield* Deferred.await(welcomed).pipe(Effect.timeout("10 seconds"));
          yield* Effect.sleep("200 millis");
          const checked = yield* Ref.get(checks);
          assert.strictEqual(checked, 1 + refusals);
          const said = yield* Queue.clear(heard);
          const reports = said.filter(({ _tag }) => _tag !== "Ping");
          assert.isEmpty(reports);
          yield* Fiber.interrupt(linked);
        }
      }).pipe(Effect.scoped, platform),
    TIMEOUT,
  );

  /** `socket`, which holds its messages back until it has `count`, and then hears them at once. */
  const together = (socket: Socket.WebSocketLike, count: number): Socket.WebSocketLike => {
    const listen = socket.addEventListener.bind(socket);
    const held: Array<Socket.WebSocketEvent> = [];
    const addEventListener: typeof listen = (type, listener, options) => {
      if (type !== "message") return listen(type, listener, options);
      listen(type, (event) => {
        if (held.push(event) === count) for (const each of held) listener(each);
      });
    };
    return Object.assign(socket, { addEventListener });
  };

  // Catches a request that the check after a reconnection replaces, so that the member waits a
  // minute for its answer.
  it.live(
    "answer a request that comes before the welcome, and then let a turn open its seat",
    () =>
      Effect.gen(function* () {
        const checking = yield* Deferred.make<void>();
        const { origin, instance, next } = yield* welcoming(1, Effect.void, (welcome) => [
          // The computer reads the first message alone, and those that come meanwhile in one go.
          { _tag: "Ping" },
          { _tag: "CheckHarnesses" },
          welcome,
          openSeat("turn-1"),
        ]);
        const place = waitingPlace(
          Effect.succeed([report(true)]),
          Deferred.succeed(checking, undefined),
        );
        const dial = yield* Socket.WebSocketConstructor;
        yield* keepLinked(link(origin), place, instance).pipe(
          Effect.provideService(Socket.WebSocketConstructor, (url, options) =>
            together(dial(url, options), 4),
          ),
          Effect.forkScoped,
        );
        yield* next("Hello");
        const answer = yield* next("HarnessesChecked").pipe(Effect.timeout("3 seconds"));
        assert(answer._tag === "HarnessesChecked");
        assert.deepStrictEqual(answer.harnesses, [report(true)]);
        yield* Deferred.await(checking).pipe(Effect.timeout("3 seconds"));
      }).pipe(Effect.scoped, platform),
    TIMEOUT,
  );

  /** A connection that hands each message over to `deliver` instead of sending it. */
  const through = (
    socket: Socket.WebSocketLike,
    deliver: (send: () => void) => void,
  ): Socket.WebSocketLike => ({
    get readyState() {
      return socket.readyState;
    },
    addEventListener: socket.addEventListener.bind(socket),
    removeEventListener: socket.removeEventListener.bind(socket),
    close: socket.close.bind(socket),
    send: (data) => {
      deliver(() => {
        if (socket.readyState === 1) socket.send(data);
      });
    },
  });

  // Catches a **Check again** that the instance answers with a check from before it, and whose own
  // result the instance then ignores.
  for (const { when, lasts, transit } of [
    { when: "during the one after a failure", lasts: 1000, transit: 0 },
    { when: "while the result of the one after a failure is on its way", lasts: 0, transit: 500 },
  ])
    it.live(
      `are those of the check that the member asked for ${when}`,
      () =>
        Effect.gen(function* () {
          const { origin, signIn } = yield* serve;
          const { client, token: device } = yield* signIn(alice);
          const checks = yield* Ref.make(0);
          const refreshing = yield* Deferred.make<void>();
          const outdated = HarnessReport.make({
            ...report(false),
            version: Option.some("0.178.0"),
          });
          const inspect = Effect.gen(function* () {
            const check = yield* Ref.updateAndGet(checks, (count) => count + 1);
            if (check === 1) return [report(false)];
            if (check > 2) return [report(true)];
            yield* Deferred.succeed(refreshing, undefined);
            yield* Effect.sleep(Duration.millis(lasts));
            return [outdated];
          });
          const dial = yield* Socket.WebSocketConstructor;
          const dials = yield* Ref.make(0);
          // Each message needs `transit` more to reach the instance, and they keep their order.
          const outgoing = yield* Queue.unbounded<() => void>();
          yield* Queue.take(outgoing).pipe(
            Effect.tap(Effect.sleep(Duration.millis(transit))),
            Effect.flatMap((send) => Effect.sync(send)),
            Effect.forever,
            Effect.forkScoped,
          );
          yield* keepLinked(
            { ...link(ServerOrigin.make(origin)), token: device },
            waitingPlace(inspect),
            { refusal: Ref.update(dials, (count) => count + 1).pipe(Effect.as(Option.none())) },
          ).pipe(
            // Nothing listens at the address that the first connection gets.
            Effect.provideService(Socket.WebSocketConstructor, (url, options) =>
              through(
                dial(Ref.getUnsafe(dials) === 0 ? "ws://127.0.0.1:9" : url, options),
                (send) => Queue.offerUnsafe(outgoing, send),
              ),
            ),
            Effect.forkScoped,
          );
          yield* Deferred.await(refreshing).pipe(Effect.timeout("10 seconds"));
          // A check that takes no time has its result on the way by then.
          yield* Effect.sleep("100 millis");
          const answered = yield* client.computer.checkComputer({ params: { computer: laptopId } });
          const linesOf = ({
            harnesses,
          }: {
            readonly harnesses: ReadonlyArray<{ readonly line: string }>;
          }) => harnesses.map(({ line }) => line);
          assert.deepStrictEqual(linesOf(answered), ["Codex · ChatGPT Plus"]);
          // Longer than the check that the request stopped had left.
          yield* Effect.sleep("1500 millis");
          const kept = yield* connected(client);
          assert.deepStrictEqual(linesOf(kept), linesOf(answered));
        }).pipe(Effect.scoped, platform),
      TIMEOUT,
    );

  // Catches a turn that records the sign-in from before the computer was out of reach, also when the
  // instance can't store the newer one, and a turn that waits for a check that a newer request
  // stopped.
  for (const { when, asks, unstored } of [
    { when: "after a failure", asks: false, unstored: 0 },
    { when: "after a failure, and once more by the member", asks: true, unstored: 0 },
    { when: "after a failure, with a report that isn't stored", asks: false, unstored: 1 },
  ])
    it.live(
      `are checked again ${when}, before a turn records its sign-in`,
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const home = yield* fs.makeTempDirectoryScoped({ prefix: "usine-plans-" });
          const codex = `${home}/codex`;
          yield* fs.writeFileString(
            codex,
            `#!/bin/sh\nexec "${process.execPath}" "${CODEX}" "$@"\n`,
          );
          yield* fs.chmod(codex, 0o755);
          const plan = (name: string) => fs.writeFileString(`${home}/plan`, name);
          yield* plan("pro");
          const now = SignInLabel.make("ChatGPT Plus");
          const refusals = yield* Ref.make(unstored);
          /** Refuses the first `unstored` writes of the newer sign-in. */
          const computers = Layer.effect(
            ComputerStore,
            Effect.map(ComputerStore, (store) => ({
              ...store,
              see: (sighting: Parameters<typeof store.see>[0]) =>
                Effect.gen(function* () {
                  const newer = sighting.harnesses.some(({ signIn }) =>
                    Option.contains(signIn, now),
                  );
                  if (newer && (yield* Ref.getAndUpdate(refusals, (left) => left - 1)) > 0)
                    return yield* ComputerStoreError.make({
                      operation: "store a computer",
                      cause: "full",
                    });
                  return yield* store.see(sighting);
                }),
            })),
          ).pipe(Layer.provide(memoryComputerStoreLayer));
          const { origin, signIn } = yield* serveWith({ computers });
          const { client, token: device } = yield* signIn(alice);
          const seats = yield* makeComputerSeats({
            root: `${home}/data`,
            binaries: new Map([[brain.harness, codex]]),
          }).pipe(
            Effect.provideService(
              ConfigProvider.ConfigProvider,
              ConfigProvider.fromUnknown({ HOME: home, PATH: "/usr/bin:/bin" }),
            ),
          );
          const instance = yield* instanceAt(ServerOrigin.make(origin), device);
          const downloads = yield* makeSourceDownloads(
            `${home}/sources`,
            instance.sources(laptopId),
            { archive: ByteSize.mebibytes(1), tree: ByteSize.mebibytes(1), concurrency: 1 },
          );
          const failures = yield* Ref.make(0);
          const checks = yield* Ref.make(0);
          const arrived = yield* Deferred.make<void>();
          const inspect = Effect.gen(function* () {
            const check = yield* Ref.updateAndGet(checks, (count) => count + 1);
            // The check after the failure goes on until the turn has arrived.
            if (check === 2) yield* Deferred.await(arrived);
            return yield* seats.inspect;
          });
          const dial = yield* Socket.WebSocketConstructor;
          yield* keepLinked(
            { ...link(ServerOrigin.make(origin)), token: device },
            { seats: { ...seats, inspect }, downloads, instance },
            {
              refusal: Effect.gen(function* () {
                yield* Effect.orDie(plan("plus"));
                yield* Ref.update(failures, (count) => count + 1);
                return Option.none();
              }),
            },
          ).pipe(
            // Nothing listens at the address that the first connection gets.
            Effect.provideService(Socket.WebSocketConstructor, (url, options) =>
              dial(Ref.getUnsafe(failures) === 0 ? "ws://127.0.0.1:9" : url, options),
            ),
            Effect.forkScoped,
          );
          const before = yield* connected(client);
          const linesBefore = before.harnesses.map(({ line }) => line);
          assert.include(linesBefore, "Codex · ChatGPT Pro", "the link opens with the last report");
          const { conversation } = yield* client.conversation.startConversation({
            payload: { scope: alpha, message: { ...text("Hello"), place: onLaptop } },
          });
          yield* until(client, conversation.id, ({ turns }) =>
            turns.every(({ state }) => state._tag !== "Queued"),
          );
          // A turn that doesn't wait has opened its seat by then.
          yield* Effect.sleep("300 millis");
          if (asks) yield* client.computer.checkComputer({ params: { computer: laptopId } });
          else yield* Deferred.succeed(arrived, undefined);
          const { turns } = yield* untilState(client, conversation.id, "Succeeded");
          const { events } = yield* client.conversation.conversationEvents({
            params: { conversation: conversation.id },
            query: {},
          });
          const recorded = [
            ...turns.map(({ ranOn }) => Option.fromNullOr(ranOn)),
            ...events.flatMap(({ event }) =>
              event._tag === "SessionTokensUpdated" ? [event.ranOn] : [],
            ),
          ].map((ranOn) => Option.getOrNull(Option.flatMap(ranOn, ({ signIn }) => signIn)));
          const left = yield* Ref.get(refusals);
          assert.isAtMost(left, 0, "the store refused the writes that it should");
          assert.deepStrictEqual(recorded, [now, now], "the turn and its usage");
        }).pipe(
          Effect.scoped,
          Effect.provide(harnessesLive.pipe(Layer.provideMerge(hostLoginLockLayer))),
          platform,
        ),
      TIMEOUT,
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

  it.live("take only the attachment that they ask for, with all of its bytes", () =>
    Effect.gen(function* () {
      const other = { ...note, id: AttachmentId.make("22222222-2222-4222-8222-222222222222") };
      const answers = [
        { reference: note, data: "YQ==" },
        { reference: other, data: "YQ==" },
        { reference: { ...note, size: 2 }, data: "YWI=" },
        { reference: note, data: "YWI=" },
      ];
      const origin = yield* listen(
        Effect.sync(() => HttpServerResponse.jsonUnsafe(answers.shift())),
      );
      const instance = yield* instanceAt(origin, token);
      const read = yield* instance.attachment(conversation, note);
      assert.deepStrictEqual(read.reference, note);
      const refused = yield* Effect.replicateEffect(
        Effect.flip(instance.attachment(conversation, note)),
        3,
      );
      for (const { message } of refused) assert.include(message, "another file than attachment");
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
