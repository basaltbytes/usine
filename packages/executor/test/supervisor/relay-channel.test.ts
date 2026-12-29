// @module-tag timing
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { createHash } from "node:crypto";
import {
  connect,
  createServer as createNetServer,
  type Server,
  type Socket,
  type NetConnectOpts,
} from "node:net";
// Real Node streams exercise the socket high-water and drain behavior.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { Duplex, PassThrough } from "node:stream";
import { Worker } from "node:worker_threads";
import { platform } from "node:process";
import { NodeHttpClient, NodeHttpServer, NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { ModelId } from "@usine/core/agent/brain";
import { SupervisorLimits } from "@usine/core/worker";
import {
  Clock,
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Latch,
  Logger,
  Option,
  Queue,
  Result,
  Schedule,
  Schema,
  Sink,
  Stream,
} from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import { TestClock } from "effect/testing";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { freePort } from "../../../../tooling/test/port.mts";
import { modelRelayServer, relayModelRequest } from "../../src/supervisor/model-relay.ts";
import {
  BRIDGE_RETRY_LINE,
  bridgeMain,
  demultiplex,
  encodeFrame,
  frameDecoder,
  FrameType,
  MAX_FRAME_PAYLOAD,
  OUTBOUND_STALL_TIMEOUT,
  relayMainArguments,
  startBridge,
} from "../../src/supervisor/relay-channel.ts";
import type { ModelRoute } from "../../src/supervisor/route.ts";
import { fakeBridge, httpRequest, statusOf } from "./relay-frames.ts";

const encoder = new TextEncoder();
const MODEL = ModelId.make("m");
const PATH = "/anthropic-messages/v1/messages";
const services = Layer.mergeAll(NodeServices.layer, NodeHttpClient.layerUndici);

/** Serves the model relay with `route` on a socket in a new temporary directory for the scope. */
const relayServer = (route: ModelRoute) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "usine-relay-" });
    const socket = `${directory}/model.sock`;
    const server = yield* NodeHttpServer.make(modelRelayServer, { path: socket });
    yield* server.serve(relayModelRequest(route, MODEL, SupervisorLimits.make({})));
    return socket;
  });

/** A route that answers each request with `answer`. */
const answering = (answer: (body: string) => Response): ModelRoute => ({
  credential: () => Effect.succeedSome("api-key"),
  request: (_slot, _path, body) => Effect.sync(() => answer(body)),
});

/** A server-sent event stream with one event, which ends only when cancelled, then runs `onCancel`. */
const endless = (onCancel: () => void) =>
  new Response(
    Stream.toReadableStream(
      Stream.concat(Stream.make(encoder.encode("data: 1\n\n")), Stream.never).pipe(
        Stream.ensuring(Effect.sync(onCancel)),
      ),
    ),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );

/** Connects to `port` on the loopback address, and resets the connection when the scope closes. */
const dialLoopback = (port: number) =>
  Effect.acquireRelease(
    Effect.callback<Socket, Error>((resume) => {
      const socket = connect(port, "127.0.0.1");
      socket.once("connect", () => resume(Effect.succeed(socket)));
      socket.once("error", (error) => resume(Effect.fail(error)));
    }),
    (socket) => Effect.sync(() => socket.resetAndDestroy()),
  );

/**
 * Listens on `path` in place of the relay server at `target`, and pipes each connection after the
 * first to `target`. Holds the first connection: `opened` completes when it arrives and `closed`
 * when its peer ends it.
 */
const holdFirstConnection = (path: string, target: string) =>
  Effect.gen(function* () {
    const opened = yield* Deferred.make<void>();
    const closed = yield* Deferred.make<void>();
    let first = true;
    const server = createNetServer({ allowHalfOpen: true }, (socket) => {
      if (first) {
        first = false;
        Deferred.doneUnsafe(opened, Effect.void);
        socket.on("end", () => Deferred.doneUnsafe(closed, Effect.void));
        socket.on("error", () => undefined);
        socket.resume();
        return;
      }
      const upstream = connect({ path: target, allowHalfOpen: true });
      socket.pipe(upstream);
      upstream.pipe(socket);
      socket.on("error", () => upstream.destroy());
      upstream.on("error", () => socket.destroy());
      socket.on("close", () => upstream.destroy());
      upstream.on("close", () => socket.destroy());
    });
    yield* Effect.acquireRelease(
      Effect.callback<void, Error>((resume) => {
        server.once("error", (error) => resume(Effect.fail(error)));
        server.listen(path, () => resume(Effect.void));
      }),
      () => Effect.sync(() => server.close()),
    );
    return { opened: Deferred.await(opened), closed: Deferred.await(closed) };
  });

/**
 * Runs the relay main and its bridge as processes on this host, as they run in a sandbox, with
 * the bridge's channel carried to `target`. Returns the port on which the relay main listens.
 */
const hostRelay = (target: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "usine-main-" });
    const bridgeSocket = `${directory}/relay.sock`;
    const probeTarget = yield* holdFirstConnection(`${directory}/target.sock`, target);
    const port = yield* freePort;
    yield* spawner.spawn(
      ChildProcess.make("node", relayMainArguments(port, bridgeSocket, 10_000), {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "inherit",
      }),
    );
    const bridge = yield* startBridge(
      ChildProcess.make("node", bridgeMain(bridgeSocket), { stderr: "pipe" }),
      "host-test",
      `${directory}/target.sock`,
    );
    // The relay main listens for the harness only after the bridge connects, so the test probes
    // its port. The probe's stream takes one of the host's connections. Resetting the probe makes
    // the relay main reset the stream, and the host releases it before it closes the stream's
    // upstream connection; the test's requests start then, and have every connection.
    yield* Effect.gen(function* () {
      yield* dialLoopback(port).pipe(
        Effect.retry(Schedule.spaced("50 millis")),
        Effect.timeout("10 seconds"),
      );
      yield* probeTarget.opened.pipe(Effect.timeout("10 seconds"));
    }).pipe(Effect.scoped);
    yield* probeTarget.closed.pipe(Effect.timeout("10 seconds"));
    return { port, bridge };
  });

/** Posts `body` to the relay main on `port`, as the harness does. */
const post = (port: number, body: string) =>
  HttpClientRequest.post(`http://127.0.0.1:${port}${PATH}`).pipe(
    HttpClientRequest.bodyText(body, "application/json"),
    HttpClient.execute,
  );

/** Waits for one turn of Node's event loop, in which stream events run. */
const nextTurn = Effect.callback<void>((resume) => {
  setImmediate(() => resume(Effect.void));
});

/** Listens on `path`, and returns once the server accepts connections. */
const listen = (server: Server, path: string) =>
  Effect.callback<void, Error>((resume) => {
    server.once("error", (error) => resume(Effect.fail(error)));
    server.listen(path, () => resume(Effect.void));
  });

/**
 * Creates a socket file at `path` that no process listens on. It refuses connections, as the relay
 * main's does between `bind` and `listen`.
 */
const refusingSocket = Effect.fnUntraced(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  const server = createNetServer();
  // Closing a server removes only the path that it listened on.
  yield* listen(server, `${path}.bound`);
  yield* fs.rename(`${path}.bound`, path);
  yield* Effect.callback<void>((resume) => {
    server.close(() => resume(Effect.void));
  });
});

/** Runs each timer of the bridge at once and moves its clock by the timer's delay. */
const TIMERS_ON_TIME = `(retry, delay) => {
  now += delay;
  setImmediate(retry);
}`;

/** Runs the bridge's first timer after its default deadline, with a relay that listens by then. */
const TIMER_AFTER_DEADLINE = `(retry) => {
  now = 10_001;
  require("node:fs").rmSync(process.argv[1], { force: true });
  net.createServer((socket) => socket.end()).listen(process.argv[1], retry);
}`;

/** A spawner whose only process is `process`, which ignores its stdin. */
const spawnerOf = (
  process: Pick<
    ChildProcessSpawner.ChildProcessHandle,
    "stdout" | "stderr" | "isRunning" | "kill" | "exitCode"
  >,
) =>
  ChildProcessSpawner.make(() =>
    Effect.succeed(
      ChildProcessSpawner.makeHandle({
        ...process,
        pid: ChildProcessSpawner.ProcessId(1),
        stdin: Sink.drain,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void),
      }),
    ),
  );

const ClockReport = Schema.fromJsonString(
  Schema.Struct({ attempts: Schema.Array(Schema.Finite), exitedAt: Schema.Finite }),
);

/**
 * Runs the bridge for `path` with its default connect timeout, on a clock that only its timers
 * move. Returns how it ended, and the times in milliseconds at which it connected and exited.
 */
const bridgeOnControlledClock = Effect.fnUntraced(function* (path: string, setTimeout: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const clock = `{
    const net = require("node:net");
    const attempts = [];
    let now = 0;
    Date.now = () => now;
    globalThis.setTimeout = ${setTimeout};
    require("node:diagnostics_channel").subscribe("net.client.socket", () => attempts.push(now));
    process.on("exit", () =>
      require("node:fs").writeSync(1, JSON.stringify({ attempts, exitedAt: now })),
    );
  }`;
  const [flag = "", script = "", ...argv] = bridgeMain(path);
  const handle = yield* spawner.spawn(
    ChildProcess.make("node", [flag, clock + script, ...argv], { stderr: "pipe" }),
  );
  const [stdout, stderr, exitCode] = yield* Effect.all(
    [
      handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
      handle.stderr.pipe(Stream.decodeText(), Stream.mkString),
      handle.exitCode,
    ],
    { concurrency: "unbounded" },
  ).pipe(Effect.timeout("10 seconds"));
  const { attempts, exitedAt } = yield* Schema.decodeEffect(ClockReport)(stdout);
  return { attempts, exitedAt, exitCode: Number(exitCode), stderr: stderr.trim().split("\n") };
});

const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

describe("the relay channel's frames", () => {
  it("decodes frames split across reads", () => {
    const frames = [
      encodeFrame(FrameType.open, 1),
      encodeFrame(FrameType.data, 1, encoder.encode("hello")),
      encodeFrame(FrameType.data, 2, new Uint8Array(MAX_FRAME_PAYLOAD).fill(7)),
      encodeFrame(FrameType.end, 1),
      encodeFrame(FrameType.reset, 4_000_000_000),
    ];
    const bytes = Buffer.concat(frames);
    for (const size of [1, 7, 9, 4096, bytes.length]) {
      const decode = frameDecoder();
      const decoded = [];
      for (let start = 0; start < bytes.length; start += size) {
        const result = decode(bytes.subarray(start, start + size));
        assert(Result.isSuccess(result));
        decoded.push(...result.success);
      }
      assert.deepStrictEqual(
        decoded.map(({ type, stream, payload }) => [type, stream, payload.byteLength]),
        [
          [FrameType.open, 1, 0],
          [FrameType.data, 1, 5],
          [FrameType.data, 2, MAX_FRAME_PAYLOAD],
          [FrameType.end, 1, 0],
          [FrameType.reset, 4_000_000_000, 0],
        ],
        `chunks of ${size} bytes`,
      );
    }
  });

  it("refuses a payload over 64 KiB and an unknown type", () => {
    const oversized = Buffer.alloc(9);
    oversized.writeUInt8(FrameType.data, 0);
    oversized.writeUInt32BE(1, 1);
    oversized.writeUInt32BE(MAX_FRAME_PAYLOAD + 1, 5);
    assert.deepStrictEqual(
      frameDecoder()(oversized),
      Result.fail("a frame's payload of 65537 bytes exceeds 65536"),
    );
    const unknown = Buffer.from(encodeFrame(FrameType.end, 1));
    unknown.writeUInt8(9, 0);
    assert.deepStrictEqual(frameDecoder()(unknown), Result.fail("a frame has the unknown type 9"));
  });
});

describe("the relay channel's host demultiplexer", () => {
  it.effect("stops reading opens and pauses the upstream until a blocked output drains", () =>
    Effect.gen(function* () {
      const reading = yield* Deferred.make<void>();
      const writable = yield* Latch.make();
      const upstream = new PassThrough();
      let pulls = 0;
      let connections = 0;
      let warnings = 0;
      const input = Stream.make(encodeFrame(FrameType.open, 1)).pipe(
        Stream.concat(
          Stream.fromEffect(
            Effect.sync(() => {
              upstream.write(Buffer.alloc(2 * 1024 ** 2));
              return encodeFrame(FrameType.open, 2);
            }),
          ),
        ),
        Stream.concat(
          Stream.paginate(3, (id) =>
            Effect.sync(() => {
              pulls++;
              return [
                [encodeFrame(FrameType.open, id)],
                id < 40 ? Option.some(id + 1) : Option.none(),
              ] as const;
            }),
          ),
        ),
      );
      const sink = Sink.forEach(() =>
        Deferred.succeed(reading, undefined).pipe(Effect.andThen(writable.await)),
      );
      const channel = yield* demultiplex(input, sink, () =>
        ++connections === 1 ? upstream : new PassThrough(),
      ).pipe(
        Effect.provide(
          Logger.layer([
            Logger.make(({ logLevel }) => {
              if (logLevel === "Warn") warnings++;
            }),
          ]),
        ),
        Effect.forkScoped,
      );
      yield* Deferred.await(reading);
      assert.isTrue(upstream.isPaused());
      assert.strictEqual(pulls, 0, "input stopped at the chunk that crossed the high-water mark");
      yield* writable.open;
      const end = yield* Fiber.join(channel);
      assert.deepStrictEqual(end, { _tag: "Closed" });
      assert.strictEqual(pulls, 38);
      assert.strictEqual(warnings, 1);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "counts each queued frame's memory, not only its bytes, against the high-water mark",
    () =>
      Effect.gen(function* () {
        const reading = yield* Deferred.make<void>();
        let pulls = 0;
        // Eight streams that stay open, then chunks of 1,000 refused opens: 9 KB each, whose
        // 1,000 `reset` answers hold far more memory than their 9 KB.
        const input = Stream.make(
          Buffer.concat(
            Array.from({ length: 8 }, (_, index) => encodeFrame(FrameType.open, index + 1)),
          ),
        ).pipe(
          Stream.concat(
            Stream.paginate(9, (first) =>
              Effect.sync(() => {
                pulls++;
                const frames = Array.from({ length: 1000 }, (_, index) =>
                  encodeFrame(FrameType.open, first + index),
                );
                return [[Buffer.concat(frames)], Option.some(first + 1000)] as const;
              }),
            ),
          ),
        );
        const sink = Sink.forEach(() =>
          Deferred.succeed(reading, undefined).pipe(Effect.andThen(Effect.never)),
        );
        yield* demultiplex(input, sink, () => new PassThrough()).pipe(Effect.forkScoped);
        yield* Deferred.await(reading);
        // Until the input stays unread for 20 turns of the event loop, or 1 MiB of opens is read.
        for (
          let still = 0, last = -1;
          still < 20 && pulls < 120;
          still = pulls === last ? still + 1 : 0
        ) {
          last = pulls;
          yield* nextTurn;
        }
        // 1 MiB over 1,000 frames of 9 bytes and 256 of overhead each is 4 chunks.
        assert.isAtMost(pulls, 5, `the channel stopped reading after ${pulls} chunks of opens`);
      }).pipe(Effect.scoped),
  );

  it.effect("ends the channel when its output takes no frame for the stall timeout", () =>
    Effect.gen(function* () {
      const reading = yield* Deferred.make<void>();
      const upstream = new PassThrough();
      // The bridge's stdout: a stream whose 2 MiB answer fills the output that the sandbox stopped
      // reading, bytes that aren't frames, then the end of the bridge, which the host sees only if
      // it reads on.
      const input = Stream.make(encodeFrame(FrameType.open, 1)).pipe(
        Stream.concat(
          Stream.fromEffect(
            Effect.sync(() => upstream.write(Buffer.alloc(2 * 1024 ** 2))).pipe(
              Effect.andThen(nextTurn.pipe(Effect.repeat({ until: () => upstream.isPaused() }))),
              Effect.as(encodeFrame(FrameType.data, 1, encoder.encode("request"))),
            ),
          ),
        ),
        Stream.concat(Stream.make(new Uint8Array(64).fill(0xff))),
      );
      const sink = Sink.forEach(() =>
        Deferred.succeed(reading, undefined).pipe(Effect.andThen(Effect.never)),
      );
      const channel = yield* demultiplex(input, sink, () => upstream).pipe(Effect.forkScoped);
      yield* Deferred.await(reading);
      // The channel now waits on its output, with the stall timer started.
      for (let turn = 0; turn < 5; turn++) yield* nextTurn;
      yield* TestClock.adjust("59 seconds");
      assert.strictEqual(channel.pollUnsafe(), undefined, "a stalled output ends no channel early");
      yield* TestClock.adjust("1 second");
      // The writer that the stalled output holds gets 5 seconds to finish.
      yield* TestClock.adjust("5 seconds");
      const end = yield* Fiber.join(channel);
      assert.deepStrictEqual(end, {
        _tag: "Stalled",
        message: `the sandbox stopped reading the relay channel: it took no frame for ${OUTBOUND_STALL_TIMEOUT}`,
      });
      assert.isTrue(upstream.destroyed, "the stream's connection closes with the channel");
    }).pipe(Effect.scoped),
  );

  it.effect("waits for each upstream drain and releases both of its listeners", () =>
    Effect.gen(function* () {
      const writes = yield* Queue.unbounded<() => void>();
      const upstream = new Duplex({
        highWaterMark: 1,
        read() {},
        write(_chunk, _encoding, done) {
          Queue.offerUnsafe(writes, done);
        },
      });
      let pulled = 0;
      const input = Stream.make(encodeFrame(FrameType.open, 1)).pipe(
        Stream.concat(
          Stream.paginate(1, (n) =>
            Effect.sync(() => {
              pulled++;
              return [
                [encodeFrame(FrameType.data, 1, encoder.encode("a"))],
                n < 4 ? Option.some(n + 1) : Option.none(),
              ] as const;
            }),
          ),
        ),
      );
      const channel = yield* demultiplex(input, Sink.drain, () => upstream).pipe(Effect.forkScoped);
      for (let n = 1; n <= 4; n++) {
        const finishWrite = yield* Queue.take(writes);
        assert.strictEqual(pulled, n);
        assert.strictEqual(
          upstream.listenerCount("close"),
          2,
          "one stream listener and one drain waiter",
        );
        finishWrite();
      }
      const end = yield* Fiber.join(channel);
      assert.deepStrictEqual(end, { _tag: "Closed" });
      assert.strictEqual(upstream.listenerCount("drain"), 0);
      assert.strictEqual(upstream.listenerCount("close"), 1);
    }).pipe(Effect.scoped),
  );

  it.live("answers a ninth stream with reset, and serves the eight", () =>
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>();
      const socket = yield* relayServer({
        credential: () => Effect.succeedSome("api-key"),
        request: () =>
          Deferred.await(release).pipe(Effect.as(new Response("answered", { status: 200 }))),
      });
      const bridge = yield* fakeBridge;
      yield* demultiplex(bridge.input, bridge.output, () =>
        connect({ path: socket, allowHalfOpen: true }),
      ).pipe(Effect.forkScoped);
      for (let stream = 1; stream <= 9; stream++)
        yield* bridge.open(stream, httpRequest(PATH, '{"model":"m"}'));
      yield* Effect.sleep("10 millis").pipe(
        Effect.repeat({ until: () => bridge.received.length > 0 }),
        Effect.timeout("10 seconds"),
      );
      assert.deepStrictEqual(
        bridge.received.map(({ type, stream }) => [type, stream]),
        [[FrameType.reset, 9]],
      );
      yield* Deferred.succeed(release, undefined);
      for (let stream = 1; stream <= 8; stream++) {
        const response = yield* bridge.responseOf(stream);
        assert.strictEqual(statusOf(response), 200, `stream ${stream}`);
        assert.include(response, "answered");
      }
    }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.live("ends the channel on a frame that breaks the protocol, and closes its streams", () =>
    Effect.gen(function* () {
      const cancelled = yield* Deferred.make<void>();
      const socket = yield* relayServer(
        answering(() => endless(() => Deferred.doneUnsafe(cancelled, Effect.void))),
      );
      const bridge = yield* fakeBridge;
      const channel = yield* demultiplex(bridge.input, bridge.output, () =>
        connect({ path: socket, allowHalfOpen: true }),
      ).pipe(Effect.forkScoped);
      yield* bridge.open(1, httpRequest(PATH, '{"model":"m"}'));
      yield* Effect.sleep("10 millis").pipe(
        Effect.repeat({ until: () => bridge.received.some(({ stream }) => stream === 1) }),
        Effect.timeout("10 seconds"),
      );
      const unknown = Buffer.from(encodeFrame(FrameType.end, 1));
      unknown.writeUInt8(9, 0);
      yield* bridge.send(unknown);
      const ended = yield* Fiber.join(channel);
      assert.deepStrictEqual(ended, {
        _tag: "ProtocolError",
        message: "a frame has the unknown type 9",
      });
      // The relay server sees the streamed response's connection end.
      yield* Deferred.await(cancelled).pipe(Effect.timeout("10 seconds"));
    }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.live(
    "closes every open stream when the bridge exits, so the server sees the requests end",
    () =>
      Effect.gen(function* () {
        const cancelled: Array<string> = [];
        const socket = yield* relayServer(answering((body) => endless(() => cancelled.push(body))));
        const bridge = yield* fakeBridge;
        const channel = yield* demultiplex(bridge.input, bridge.output, () =>
          connect({ path: socket, allowHalfOpen: true }),
        ).pipe(Effect.forkScoped);
        yield* bridge.open(1, httpRequest(PATH, '{"model":"m","n":1}'));
        yield* bridge.open(2, httpRequest(PATH, '{"model":"m","n":2}'));
        yield* Effect.sleep("10 millis").pipe(
          Effect.repeat({
            until: () =>
              [1, 2].every((stream) => bridge.received.some((frame) => frame.stream === stream)),
          }),
          Effect.timeout("10 seconds"),
        );
        yield* bridge.close;
        const ended = yield* Fiber.join(channel);
        assert.deepStrictEqual(ended, { _tag: "Closed" });
        yield* Effect.sleep("10 millis").pipe(
          Effect.repeat({ until: () => cancelled.length === 2 }),
          Effect.timeout("10 seconds"),
        );
      }).pipe(Effect.scoped, Effect.provide(services)),
  );
});

describe("the relay main and bridge, run on this host", () => {
  it.live("pauses bridge reads when the harness socket fills and resumes after drain", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "usine-main-" });
      const path = `${directory}/relay.sock`;
      const port = yield* freePort;
      const [, script, ...argv] = relayMainArguments(port, path, 10_000);
      const paused = yield* Deferred.make<void>();
      const resumed = yield* Deferred.make<void>();
      // Observe the accepted Unix socket in the relay's own thread. Its TCP peer is the harness.
      const observeBridge = `
        process.argv.splice(1, 1);
        const { parentPort } = require("node:worker_threads");
        require("node:diagnostics_channel").subscribe("net.server.socket", ({ socket }) => {
          if (socket.remoteAddress !== undefined) return;
          socket.once("pause", () => {
            parentPort.postMessage("pause");
            socket.once("resume", () => parentPort.postMessage("resume"));
          });
        });
      `;
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const worker = new Worker(observeBridge + script, { eval: true, argv });
          worker.on("message", (event: string) => {
            Deferred.doneUnsafe(event === "pause" ? paused : resumed, Effect.void);
          });
          return worker;
        }),
        (worker) => Effect.promise(() => worker.terminate()),
      );
      const dial = (options: NetConnectOpts) =>
        Effect.acquireRelease(
          Effect.callback<Socket, Error>((resume) => {
            const socket = connect(options);
            socket.once("connect", () => resume(Effect.succeed(socket)));
            socket.once("error", (e) => resume(Effect.fail(e)));
          }).pipe(Effect.retry(Schedule.spaced("20 millis")), Effect.timeout("10 seconds")),
          (socket) =>
            Effect.sync(() => {
              socket.destroy();
            }),
        );
      const bridge = yield* dial({ path });
      const harness = yield* dial({ host: "127.0.0.1", port });
      // The relay sends OPEN only after it accepts the harness connection.
      yield* Effect.callback<void>((resume) => {
        bridge.once("data", () => resume(Effect.void));
      });
      const frame = encodeFrame(FrameType.data, 1, new Uint8Array(MAX_FRAME_PAYLOAD));
      for (let i = 0; i < 256; i++) bridge.write(frame);
      yield* Deferred.await(paused).pipe(Effect.timeout("10 seconds"));
      harness.resume();
      yield* Deferred.await(resumed).pipe(Effect.timeout("10 seconds"));
    }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.live("carries a streamed response whose events arrive as sent", () =>
    Effect.gen(function* () {
      // Five events, 200 milliseconds apart, each with the time at which the route sent it.
      const events = Stream.tick("200 millis").pipe(
        Stream.take(5),
        Stream.mapEffect(() =>
          Clock.currentTimeMillis.pipe(Effect.map((now) => encoder.encode(`data: ${now}\n\n`))),
        ),
      );
      const socket = yield* relayServer(
        answering(
          () =>
            new Response(Stream.toReadableStream(events), {
              status: 200,
              headers: { "content-type": "text/event-stream" },
            }),
        ),
      );
      const { port } = yield* hostRelay(socket);
      const response = yield* post(port, '{"model":"m"}');
      assert.strictEqual(response.status, 200);
      const delays = yield* response.stream.pipe(
        Stream.mapEffect((chunk) =>
          Clock.currentTimeMillis.pipe(
            Effect.map((received) =>
              [...new TextDecoder().decode(chunk).matchAll(/data: (\d+)/gu)].map(
                ([, sent]) => received - Number(sent),
              ),
            ),
          ),
        ),
        Stream.runCollect,
        Effect.map((chunks) => chunks.flat()),
      );
      assert.lengthOf(delays, 5);
      assert.isTrue(
        delays.every((delay) => delay < 150),
        `each event arrives as sent: ${delays.join(", ")} ms`,
      );
    }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.live("runs 8 requests at once", () =>
    Effect.gen(function* () {
      const socket = yield* relayServer({
        credential: () => Effect.succeedSome("api-key"),
        request: () =>
          Effect.sleep("1 second").pipe(Effect.as(new Response("slow", { status: 200 }))),
      });
      const { port } = yield* hostRelay(socket);
      const started = yield* Clock.currentTimeMillis;
      const answers = yield* Effect.forEach(
        Array.from({ length: 8 }, () => '{"model":"m"}'),
        (body) => post(port, body).pipe(Effect.flatMap((response) => response.text)),
        { concurrency: "unbounded" },
      );
      assert.deepStrictEqual(
        answers,
        Array.from({ length: 8 }, () => "slow"),
      );
      const elapsed = (yield* Clock.currentTimeMillis) - started;
      assert.isBelow(elapsed, 4000, `8 requests of 1 second each took ${elapsed} ms`);
    }).pipe(Effect.scoped, Effect.provide(services)),
  );

  // A relay of its own: after the 8 requests above, the client may open a ninth connection beside
  // its 8 idle ones, which the relay refuses by design.
  it.live("passes a 5 MiB body each way", () =>
    Effect.gen(function* () {
      const large = "y".repeat(5 * 1024 ** 2);
      const socket = yield* relayServer(
        answering((body) => new Response(`${sha256(body)}\n${large}`, { status: 200 })),
      );
      const { port } = yield* hostRelay(socket);
      const body = `{"model":"m","input":"${"x".repeat(5 * 1024 ** 2)}"}`;
      const response = yield* post(port, body);
      const text = yield* response.text;
      assert.strictEqual(text.slice(0, 64), sha256(body), "the route received the whole request");
      assert.strictEqual(
        sha256(text.slice(65)),
        sha256(large),
        "the harness received the whole response",
      );
    }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.effect("kills the bridge on a protocol error while its process is still running", () =>
    Effect.gen(function* () {
      const killed = yield* Deferred.make<void>();
      const unknown = Uint8Array.from(encodeFrame(FrameType.open, 1));
      unknown[0] = 9;
      const spawner = spawnerOf({
        stdout: Stream.make(unknown).pipe(Stream.concat(Stream.never)),
        stderr: Stream.empty,
        isRunning: Deferred.isDone(killed).pipe(Effect.map((done) => !done)),
        kill: () => Deferred.succeed(killed, undefined).pipe(Effect.asVoid),
        exitCode: Deferred.await(killed).pipe(Effect.as(ChildProcessSpawner.ExitCode(143))),
      });
      const bridge = yield* startBridge(ChildProcess.make("bridge"), "test", "unused").pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      assert.deepStrictEqual((yield* bridge.ended).exitCode, Option.some(143));
    }).pipe(Effect.scoped),
  );

  it.effect("logs one refusal when the bridge's stderr arrives in pieces", () =>
    Effect.gen(function* () {
      const cause = "connecting to relay.sock failed with ECONNREFUSED";
      const spawner = spawnerOf({
        stdout: Stream.empty,
        stderr: Stream.make(
          BRIDGE_RETRY_LINE.slice(0, 9),
          `${BRIDGE_RETRY_LINE.slice(9)}\n`,
          cause.slice(0, 9),
          `${cause.slice(9)}\n`,
        ).pipe(Stream.encodeText),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(2)),
      });
      let refusals = 0;
      const ended = yield* startBridge(ChildProcess.make("bridge"), "test", "unused").pipe(
        Effect.flatMap((bridge) => bridge.ended),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provide(
          Logger.layer([
            Logger.make(({ logLevel, message }) => {
              if (logLevel === "Info" && String(message).includes("refused its bridge")) refusals++;
            }),
          ]),
        ),
      );
      assert.strictEqual(refusals, 1);
      assert.deepStrictEqual(ended, { exitCode: Option.some(2), stderr: cause });
    }).pipe(Effect.scoped),
  );

  it.live("connects the bridge once the relay listens on a socket that refused it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "usine-main-" });
      const path = `${directory}/relay.sock`;
      yield* refusingSocket(path);
      const refused = yield* Deferred.make<unknown>();
      const bridge = yield* startBridge(
        ChildProcess.make("node", bridgeMain(path), { stderr: "pipe" }),
        "host-test",
        `${directory}/model.sock`,
      ).pipe(
        Effect.provide(
          Logger.layer([
            Logger.make(({ logLevel, message }) => {
              if (logLevel === "Info" && String(message).includes("refused its bridge"))
                Deferred.doneUnsafe(refused, Effect.succeed(message));
            }),
          ]),
        ),
      );
      const logged = yield* Deferred.await(refused).pipe(Effect.timeout("10 seconds"));
      assert.deepStrictEqual(logged, [
        "The supervisor sandbox's model relay refused its bridge, which tries again",
        { container: "host-test", retryMillis: 20 },
      ]);
      const connected = yield* Deferred.make<void>();
      const relay = yield* Effect.acquireRelease(
        Effect.sync(() =>
          createNetServer((socket) => {
            socket.on("error", () => undefined);
            Deferred.doneUnsafe(connected, Effect.void);
          }),
        ),
        (server) => Effect.sync(() => server.close()),
      );
      yield* fs.remove(path);
      yield* listen(relay, path);
      yield* Deferred.await(connected).pipe(Effect.timeout("10 seconds"));
      const exit = yield* bridge.exit;
      assert.deepStrictEqual(exit, Option.none());
    }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.live("retries a refused connection every 20 milliseconds for 10 seconds", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "usine-main-" });
      const path = `${directory}/relay.sock`;
      yield* refusingSocket(path);
      const ended = yield* bridgeOnControlledClock(path, TIMERS_ON_TIME);
      assert.strictEqual(ended.exitCode, 2);
      assert.deepStrictEqual(ended.stderr, [
        BRIDGE_RETRY_LINE,
        `connecting to ${path} failed with ECONNREFUSED`,
      ]);
      assert.deepStrictEqual(
        ended.attempts,
        Array.from({ length: 501 }, (_, index) => index * 20),
      );
    }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.live("doesn't retry a connection that fails with another error than a refusal", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "usine-main-" });
      // A file can have this path, but it's too long for a socket's address.
      const path = `${directory}/${"x".repeat(150)}`;
      yield* fs.writeFileString(path, "");
      const ended = yield* bridgeOnControlledClock(path, TIMERS_ON_TIME);
      assert.strictEqual(ended.exitCode, 2);
      assert.lengthOf(ended.stderr, 1);
      assert.notInclude(ended.stderr[0], "ECONNREFUSED");
      assert.deepStrictEqual(ended.attempts, [0]);
    }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.live("gives up on a socket that doesn't appear within 10 seconds", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "usine-main-" });
      const path = `${directory}/relay.sock`;
      const ended = yield* bridgeOnControlledClock(path, TIMERS_ON_TIME);
      assert.deepStrictEqual(ended, {
        attempts: [],
        exitedAt: 10_020,
        exitCode: 3,
        stderr: [`the relay's socket ${path} didn't appear within 10000 ms`],
      });
    }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.live("doesn't connect to a relay that listens after the deadline", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "usine-main-" });
      const refusing = `${directory}/refusing.sock`;
      yield* refusingSocket(refusing);
      const refused = yield* bridgeOnControlledClock(refusing, TIMER_AFTER_DEADLINE);
      assert.strictEqual(refused.exitCode, 2);
      assert.strictEqual(
        refused.stderr.at(-1),
        `connecting to ${refusing} failed with ECONNREFUSED`,
      );
      assert.deepStrictEqual(refused.attempts, [0]);
      const missing = yield* bridgeOnControlledClock(
        `${directory}/missing.sock`,
        TIMER_AFTER_DEADLINE,
      );
      assert.strictEqual(missing.exitCode, 3);
      assert.deepStrictEqual(missing.attempts, []);
    }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.live("reports a bridge that can't reach the relay main", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "usine-main-" });
      yield* fs.writeFileString(`${directory}/relay.sock`, "not a socket");
      const bridge = yield* startBridge(
        ChildProcess.make("node", bridgeMain(`${directory}/relay.sock`, 100), { stderr: "pipe" }),
        "host-test",
        `${directory}/model.sock`,
      );
      const ended = yield* bridge.ended.pipe(Effect.timeout("10 seconds"));
      assert.deepStrictEqual(ended.exitCode, Option.some(2));
      // The bridge runs in a Linux sandbox; this test runs it on the host, and macOS answers a
      // connection to a file that isn't a socket with ENOTSOCK.
      assert.strictEqual(
        ended.stderr,
        `connecting to ${directory}/relay.sock failed with ${platform === "darwin" ? "ENOTSOCK" : "ECONNREFUSED"}`,
      );
      const exit = yield* bridge.exit;
      assert.deepStrictEqual(exit, Option.some(ended));
    }).pipe(Effect.scoped, Effect.provide(services)),
  );
});
