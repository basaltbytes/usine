import { connect } from "node:net";
// Node sockets expose write backpressure through the duplex stream drain event.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import type { Duplex } from "node:stream";
import { NodeHttpServer } from "@effect/platform-node";
import { SupervisorUnavailable } from "@usine/agents/supervisor";
import type { ModelId } from "@usine/core/agent/brain";
import type { SupervisorLimits } from "@usine/core/worker";
import {
  type Cause,
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Latch,
  Option,
  Queue,
  Ref,
  Result,
  Schedule,
  type Sink,
  Stream,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import type { CommandResult } from "../child-command.ts";
import type { ContainerRuntime } from "../remote/runtime.ts";
import {
  MAX_RELAY_CONNECTIONS,
  modelRelayServer,
  RELAY_CHECK_PATH,
  relayModelRequest,
} from "./model-relay.ts";
import { type ModelRoute, ModelRouteError } from "./route.ts";

/** The port inside the sandbox on which the model relay listens, on the loopback address. */
export const MODEL_RELAY_PORT = 8787;

/** The socket in the sandbox's own `/tmp` on which the relay main accepts the bridge. */
export const RELAY_BRIDGE_SOCKET = "/tmp/usine-relay.sock";

/** The largest payload of one frame, in bytes. */
export const MAX_FRAME_PAYLOAD = 64 * 1024;

const HEADER_BYTES = 9;

/** How long a new sandbox's model relay has to accept connections. */
const RELAY_START_TIMEOUT = "30 seconds";

const RELAY_START_TIMEOUT_MILLIS = 30_000;

/** How long the bridge has to connect to the relay main's socket, in milliseconds. */
const BRIDGE_CONNECT_TIMEOUT_MILLIS = 10_000;

/** How long the bridge waits before it looks for the socket or connects again, in milliseconds. */
const BRIDGE_RETRY_MILLIS = 20;

/** The line that the bridge writes to its stderr when the socket first refuses its connection. */
export const BRIDGE_RETRY_LINE = `the relay's socket refused the connection; retrying every ${BRIDGE_RETRY_MILLIS} ms`;

/** The frame types of the relay channel. */
export const FrameType = { open: 1, data: 2, end: 3, reset: 4 } as const;
export type FrameType = (typeof FrameType)[keyof typeof FrameType];

/** One frame of the relay channel: the bytes of stream `stream`, or an event of it. */
export interface Frame {
  readonly type: FrameType;
  readonly stream: number;
  readonly payload: Uint8Array;
}

/**
 * The sandbox's main process. Listens on the bridge socket in the sandbox's `/tmp`, accepts one
 * connection there (the bridge), removes the socket file, and only then listens for the harness
 * on the loopback port. Carries each harness connection as a stream of frames over the bridge.
 * Exits with 0 when the bridge closes, and with 1 when no bridge connects within the start
 * timeout, in milliseconds, or the host breaks the frame protocol.
 */
const RELAY_MAIN_SCRIPT = String.raw`
const net = require("node:net");
const fs = require("node:fs");
const [port, bridgePath, startTimeout] = process.argv.slice(1);
const OPEN = 1, DATA = 2, END = 3, RESET = 4, HEADER = 9, MAX_PAYLOAD = 65536;
const fail = (message) => {
  process.stderr.write(message + "\n");
  process.exit(1);
};
const frame = (type, id, payload = Buffer.alloc(0)) => {
  const header = Buffer.alloc(HEADER);
  header.writeUInt8(type, 0);
  header.writeUInt32BE(id, 1);
  header.writeUInt32BE(payload.length, 5);
  return Buffer.concat([header, payload]);
};
let bridge = null;
let waiting = false;
let nextId = 1;
const clients = new Map();
const send = (buffer) => {
  if (bridge.write(buffer) || waiting) return;
  waiting = true;
  for (const client of clients.values()) client.pause();
  bridge.once("drain", () => {
    waiting = false;
    for (const client of clients.values()) client.resume();
  });
};
const listener = net.createServer({ allowHalfOpen: true }, (client) => {
  const id = nextId++;
  clients.set(id, client);
  if (waiting) client.pause();
  send(frame(OPEN, id));
  client.on("data", (chunk) => {
    for (let start = 0; start < chunk.length; start += MAX_PAYLOAD)
      send(frame(DATA, id, chunk.subarray(start, start + MAX_PAYLOAD)));
  });
  client.on("end", () => clients.has(id) && send(frame(END, id)));
  client.on("close", () => clients.delete(id) && send(frame(RESET, id)));
  client.on("error", () => {});
});
const startTimer = setTimeout(
  () => fail("no bridge connected within " + startTimeout + " ms"),
  Number(startTimeout),
);
const bridgeServer = net.createServer((socket) => {
  if (bridge !== null) return socket.destroy();
  bridge = socket;
  bridgeServer.close();
  fs.rmSync(bridgePath, { force: true });
  clearTimeout(startTimer);
  listener.listen(Number(port), "127.0.0.1");
  let buffered = Buffer.alloc(0);
  socket.on("data", (chunk) => {
    buffered = buffered.length === 0 ? chunk : Buffer.concat([buffered, chunk]);
    while (buffered.length >= HEADER) {
      const type = buffered.readUInt8(0);
      const id = buffered.readUInt32BE(1);
      const length = buffered.readUInt32BE(5);
      if (type < OPEN || type > RESET) fail("the host sent a frame of unknown type " + type);
      if (length > MAX_PAYLOAD) fail("the host sent a frame of " + length + " bytes");
      if (buffered.length < HEADER + length) break;
      const payload = buffered.subarray(HEADER, HEADER + length);
      buffered = buffered.subarray(HEADER + length);
      const client = clients.get(id);
      if (client === undefined) continue;
      if (type === DATA) {
        if (client.write(payload)) continue;
        socket.pause();
        const resume = () => {
          client.off("drain", resume);
          client.off("close", resume);
          socket.resume();
        };
        client.on("drain", resume);
        client.on("close", resume);
      } else if (type === END) client.end();
      else if (type === RESET) {
        clients.delete(id);
        client.destroy();
      }
    }
  });
  socket.on("close", () => process.exit(0));
  socket.on("error", () => process.exit(0));
});
bridgeServer.listen(bridgePath);
`;

/**
 * The bridge, which the orchestrator runs with `<runtime> exec --interactive`. Waits for the relay
 * main's socket, connects to it, and pipes its stdin to the socket and the socket to its stdout.
 * The relay main's `bind` creates the socket file before its `listen` accepts connections, so the
 * bridge tries again when its connection is refused, until the connect timeout in milliseconds,
 * and writes `BRIDGE_RETRY_LINE` to its stderr on the first refusal. Exits when its stdin ends or
 * the socket closes, with 2 when it can't connect and with 3 when the socket doesn't appear.
 */
const BRIDGE_SCRIPT = String.raw`
const net = require("node:net");
const fs = require("node:fs");
const [path, connectTimeout] = process.argv.slice(1);
const deadline = Date.now() + Number(connectTimeout);
const fail = (code, message) => {
  process.stderr.write(message + "\n");
  process.exit(code);
};
const failConnect = (error) =>
  fail(2, "connecting to " + path + " failed with " + (error.code ?? error.message));
let refusal = null;
const start = () => {
  if (Date.now() > deadline) {
    if (refusal !== null) failConnect(refusal);
    fail(3, "the relay's socket " + path + " didn't appear within " + connectTimeout + " ms");
  }
  if (!fs.existsSync(path)) return setTimeout(start, ${BRIDGE_RETRY_MILLIS});
  const socket = net.connect(path);
  socket.on("connect", () => {
    process.stdin.pipe(socket);
    socket.pipe(process.stdout);
    socket.on("close", () => process.exit(0));
  });
  socket.on("error", (error) => {
    if (error.code !== "ECONNREFUSED") failConnect(error);
    if (refusal === null) process.stderr.write("${BRIDGE_RETRY_LINE}\n");
    refusal = error;
    setTimeout(start, ${BRIDGE_RETRY_MILLIS});
  });
};
process.stdin.on("end", () => process.exit(0));
start();
`;

/** Exits with 0 once the model relay accepts connections, and with 1 if it refuses them. */
const RELAY_PROBE = String.raw`
require("node:net")
  .connect(Number(process.argv[1]), "127.0.0.1")
  .on("connect", () => process.exit(0))
  .on("error", () => process.exit(1));
`;

/**
 * Sends one request through the model relay's port to a path that the relay refuses, and exits
 * with 0 once the relay answers with its refusal. Otherwise prints the cause and exits with 1.
 */
const RELAY_REQUEST_PROBE = String.raw`
const [port, path] = process.argv.slice(1);
const fail = (message) => {
  process.stderr.write(message + "\n");
  process.exit(1);
};
require("node:http")
  .get({ host: "127.0.0.1", port: Number(port), path }, (response) => {
    let body = "";
    response.setEncoding("utf8");
    response.on("data", (chunk) => (body += chunk));
    response.on("end", () =>
      response.statusCode === 404 && body.includes("usine_model_relay")
        ? process.exit(0)
        : fail("the relay answered " + response.statusCode + " instead of its refusal"),
    );
  })
  .on("error", (error) =>
    fail("the request through port " + port + " failed with " + (error.code ?? error.message)),
  );
`;

/**
 * The arguments of `node` that run the relay main: it listens for the harness on `port` once a
 * bridge connects to `bridgeSocket` within `startTimeoutMillis`.
 */
export const relayMainArguments = (
  port: number,
  bridgeSocket: string,
  startTimeoutMillis: number,
): ReadonlyArray<string> => [
  "-e",
  RELAY_MAIN_SCRIPT,
  String(port),
  bridgeSocket,
  String(startTimeoutMillis),
];

/** The sandbox's main process, the relay main, as its arguments to `node`. */
export const relayMain = relayMainArguments(
  MODEL_RELAY_PORT,
  RELAY_BRIDGE_SOCKET,
  RELAY_START_TIMEOUT_MILLIS,
);

/**
 * The arguments of `node` that run the bridge, which connects to the relay main's socket at
 * `bridgeSocket` within `connectTimeoutMillis`.
 */
export const bridgeMain = (
  bridgeSocket: string,
  connectTimeoutMillis: number = BRIDGE_CONNECT_TIMEOUT_MILLIS,
): ReadonlyArray<string> => ["-e", BRIDGE_SCRIPT, bridgeSocket, String(connectTimeoutMillis)];

/** The arguments of `<runtime> exec` that run the bridge in `container`. */
const bridgeArguments = (runtime: ContainerRuntime, container: string): ReadonlyArray<string> => [
  "exec",
  "--interactive",
  // Podman doesn't document whether detach keys apply without a TTY; none apply here.
  ...(runtime === "podman" ? ["--detach-keys", ""] : []),
  container,
  "node",
  ...bridgeMain(RELAY_BRIDGE_SOCKET),
];

/** Returns frame `type` of `stream` with `payload`, which is at most 64 KiB. */
export const encodeFrame = (
  type: FrameType,
  stream: number,
  payload: Uint8Array = new Uint8Array(0),
): Uint8Array => {
  const frame = Buffer.alloc(HEADER_BYTES + payload.byteLength);
  frame.writeUInt8(type, 0);
  frame.writeUInt32BE(stream, 1);
  frame.writeUInt32BE(payload.byteLength, 5);
  frame.set(payload, HEADER_BYTES);
  return frame;
};

/** Returns the data frames of `stream` that carry `chunk`, each with at most 64 KiB. */
const dataFrames = (stream: number, chunk: Uint8Array): ReadonlyArray<Uint8Array> => {
  const frames: Array<Uint8Array> = [];
  for (let start = 0; start < chunk.byteLength; start += MAX_FRAME_PAYLOAD)
    frames.push(
      encodeFrame(FrameType.data, stream, chunk.subarray(start, start + MAX_FRAME_PAYLOAD)),
    );
  return frames;
};

const isFrameType = (type: number): type is FrameType =>
  type >= FrameType.open && type <= FrameType.reset;

/**
 * Returns a decoder that takes the channel's bytes in chunks of any size and returns the frames
 * that they complete. Fails with the protocol error for a frame of an unknown type or a payload
 * over 64 KiB; a decoder that failed takes no more chunks.
 */
export const frameDecoder = () => {
  let buffered: Buffer = Buffer.alloc(0);
  return (chunk: Uint8Array): Result.Result<ReadonlyArray<Frame>, string> => {
    buffered = buffered.length === 0 ? Buffer.from(chunk) : Buffer.concat([buffered, chunk]);
    const frames: Array<Frame> = [];
    while (buffered.length >= HEADER_BYTES) {
      const type = buffered.readUInt8(0);
      const length = buffered.readUInt32BE(5);
      if (!isFrameType(type)) return Result.fail(`a frame has the unknown type ${type}`);
      if (length > MAX_FRAME_PAYLOAD)
        return Result.fail(`a frame's payload of ${length} bytes exceeds ${MAX_FRAME_PAYLOAD}`);
      if (buffered.length < HEADER_BYTES + length) break;
      frames.push({
        type,
        stream: buffered.readUInt32BE(1),
        payload: buffered.subarray(HEADER_BYTES, HEADER_BYTES + length),
      });
      buffered = buffered.subarray(HEADER_BYTES + length);
    }
    return Result.succeed(frames);
  };
};

/**
 * How a relay channel ended: its input closed, a frame broke the protocol, or the sandbox stopped
 * reading the channel and its input closed later.
 */
export type ChannelEnd =
  | { readonly _tag: "Closed" }
  | { readonly _tag: "ProtocolError"; readonly message: string }
  | { readonly _tag: "Stalled"; readonly message: string };

/**
 * The bytes of outbound frames above which the channel pauses every stream's connection and stops
 * reading frames, each frame counted with `FRAME_OVERHEAD_BYTES`.
 */
const OUTBOUND_HIGH_WATER = 1024 ** 2;

/** The memory that a queued frame holds beyond its bytes, such as a 9-byte `reset`'s buffer. */
const FRAME_OVERHEAD_BYTES = 256;

/**
 * How long the channel stays above the high-water mark, with the bridge taking no frame, before it
 * ends the channel. Model responses stream at a few kilobytes per second, so the channel falls a
 * mebibyte behind only when the sandbox has stopped reading.
 */
export const OUTBOUND_STALL_TIMEOUT = "60 seconds";

/** Waits until `socket` can take more data, or closes. */
const drained = (socket: Duplex) =>
  Effect.callback<void>((resume) => {
    const cleanup = () => {
      socket.off("drain", done);
      socket.off("close", done);
    };
    const done = () => {
      cleanup();
      resume(Effect.void);
    };
    socket.once("drain", done);
    socket.once("close", done);
    return Effect.sync(cleanup);
  });

/**
 * Carries the streams of one relay channel: reads frames from `input`, opens an upstream connection
 * for each stream that the relay main opens, and writes the frames of every stream to `output`. Answers a stream beyond `MAX_RELAY_CONNECTIONS` with
 * `reset`. Returns when `input` ends or a frame breaks the protocol, after it destroys every
 * stream's connection, so the relay server sees their requests end, and ends `output`. When
 * `output` takes no frame for `OUTBOUND_STALL_TIMEOUT`, it closes the streams then, and reads the
 * rest of `input` without handling it until `input` ends.
 */
export const demultiplex = Effect.fn("SupervisorRelayChannel.demultiplex")(function* <E1, E2>(
  input: Stream.Stream<Uint8Array, E1>,
  output: Sink.Sink<unknown, Uint8Array, never, E2>,
  connectUpstream: () => Duplex,
) {
  const outbound = yield* Queue.unbounded<Uint8Array, Cause.Done>();
  const upstreams = new Map<number, Duplex>();
  let pending = 0;
  const writable = yield* Latch.make(true);
  let refusedStreams = 0;
  const send = (frame: Uint8Array) => {
    if (!Queue.offerUnsafe(outbound, frame)) return;
    pending += frame.byteLength + FRAME_OVERHEAD_BYTES;
    if (pending <= OUTBOUND_HIGH_WATER || !writable.closeUnsafe()) return;
    for (const upstream of upstreams.values()) upstream.pause();
  };
  const sent = (frame: Uint8Array) =>
    Effect.sync(() => {
      pending -= frame.byteLength + FRAME_OVERHEAD_BYTES;
      if (pending > OUTBOUND_HIGH_WATER / 2 || !writable.openUnsafe()) return;
      for (const upstream of upstreams.values()) upstream.resume();
    });
  const writer = yield* Stream.fromQueue(outbound).pipe(
    Stream.tap(sent),
    Stream.run(output),
    Effect.exit,
    Effect.forkChild,
  );

  const open = (stream: number) => {
    const upstream = connectUpstream();
    upstreams.set(stream, upstream);
    if (!writable.isOpen()) upstream.pause();
    upstream.on("data", (chunk: Buffer) => {
      for (const frame of dataFrames(stream, chunk)) send(frame);
    });
    upstream.on("end", () => {
      if (upstreams.has(stream)) send(encodeFrame(FrameType.end, stream));
    });
    upstream.on("close", () => {
      if (upstreams.delete(stream)) send(encodeFrame(FrameType.reset, stream));
    });
    // A connection error closes the connection, which resets the stream.
    upstream.on("error", () => undefined);
  };

  const receive = Effect.fnUntraced(function* (frame: Frame) {
    const upstream = upstreams.get(frame.stream);
    switch (frame.type) {
      case FrameType.open:
        if (upstream !== undefined) return Option.some(`stream ${frame.stream} opened twice`);
        if (upstreams.size >= MAX_RELAY_CONNECTIONS) {
          // The first refusal is logged here, and the count when the channel ends.
          if (refusedStreams++ === 0) {
            yield* Effect.logWarning(
              "The supervisor model relay refused a stream: its connections are all in use",
              { stream: frame.stream, connections: MAX_RELAY_CONNECTIONS },
            );
          }
          send(encodeFrame(FrameType.reset, frame.stream));
        } else open(frame.stream);
        return Option.none();
      case FrameType.data:
        if (upstream !== undefined && !upstream.destroyed && !upstream.write(frame.payload))
          yield* drained(upstream);
        return Option.none();
      case FrameType.end:
        upstream?.end();
        return Option.none();
      case FrameType.reset:
        upstreams.delete(frame.stream);
        upstream?.destroy();
        return Option.none();
    }
  });

  /**
   * Waits until the output is below the high-water mark again. Returns why the channel ends when
   * the output takes no frame for `OUTBOUND_STALL_TIMEOUT`: a bridge that the sandbox stopped, or
   * whose exit can't reach the host while the host reads no frames.
   */
  const outputResumed = Effect.gen(function* () {
    const resumed = yield* writable.await.pipe(Effect.timeoutOption(OUTBOUND_STALL_TIMEOUT));
    if (Option.isSome(resumed)) return Option.none<string>();
    yield* Effect.logWarning(
      "The supervisor model relay ends its channel: the sandbox stopped reading it",
      { queuedBytes: pending, streams: upstreams.size, waited: OUTBOUND_STALL_TIMEOUT },
    );
    return Option.some(
      `the sandbox stopped reading the relay channel: it took no frame for ${OUTBOUND_STALL_TIMEOUT}`,
    );
  });

  const closeStreams = Effect.gen(function* () {
    const open = [...upstreams.values()];
    upstreams.clear();
    for (const upstream of open) upstream.destroy();
    yield* Queue.end(outbound);
  });

  const decode = frameDecoder();
  const outcome = yield* Ref.make<ChannelEnd>({ _tag: "Closed" });
  let discarding = false;
  yield* input.pipe(
    Stream.runForEachWhile(
      Effect.fnUntraced(function* (chunk: Uint8Array) {
        if (discarding) return true;
        const frames = decode(chunk);
        if (Result.isFailure(frames)) {
          yield* Ref.set(outcome, { _tag: "ProtocolError", message: frames.failure });
          return false;
        }
        for (const frame of frames.success) {
          const broken = yield* receive(frame);
          if (Option.isSome(broken)) {
            yield* Ref.set(outcome, { _tag: "ProtocolError", message: broken.value });
            return false;
          }
        }
        const stalled = yield* outputResumed;
        if (Option.isSome(stalled)) {
          yield* Ref.set(outcome, { _tag: "Stalled", message: stalled.value });
          // The rest of the bridge's output is read and dropped: a runtime can't deliver the exit
          // of an exec whose output nobody reads, and that holds the sandbox's other execs open.
          discarding = true;
          yield* closeStreams;
        }
        return true;
      }),
    ),
    Effect.exit,
    Effect.raceFirst(Fiber.await(writer)),
    Effect.ensuring(closeStreams),
  );
  // A bridge that reads no more frames can't hold the channel open.
  yield* Fiber.join(writer).pipe(Effect.timeout("5 seconds"), Effect.ignore);
  if (refusedStreams > 0)
    yield* Effect.logInfo(
      "The supervisor model relay refused streams while its connections were all in use",
      { refused: refusedStreams },
    );
  const ended = yield* Ref.get(outcome);
  if (ended._tag === "ProtocolError")
    yield* Effect.logWarning("The supervisor model relay's channel broke the frame protocol", {
      message: ended.message,
    });
  return ended;
});

/**
 * How a bridge's process ended: its exit code, if it had one, and its first line of stderr other
 * than `BRIDGE_RETRY_LINE`.
 */
export interface BridgeExit {
  readonly exitCode: Option.Option<number>;
  readonly stderr: string;
}

/** Describes `exit` as a cause of a relay failure. */
const describeBridgeExit = ({ exitCode, stderr }: BridgeExit) =>
  `the relay's bridge ended with ${Option.match(exitCode, {
    onNone: () => "no exit code",
    onSome: (code) => `exit code ${code}`,
  })}${stderr === "" ? "" : `: ${stderr}`}`;

/** The bridge between a sandbox's relay main and the orchestrator's relay server. */
export interface RelayBridge {
  /** Waits until the bridge's process ends, and returns how. */
  readonly ended: Effect.Effect<BridgeExit>;
  /** How the bridge's process ended, or `None` while it runs. */
  readonly exit: Effect.Effect<Option.Option<BridgeExit>>;
}

/** The most stderr that the orchestrator keeps of a bridge, in bytes. */
const BRIDGE_STDERR_BYTES = 4096;

const reportsRetry = (stderr: string) => stderr.split("\n").includes(BRIDGE_RETRY_LINE);

/**
 * Starts the bridge of `container` with `command`, such as `<runtime> exec` with
 * `bridgeArguments`, and carries its channel to the relay server's socket at `target` for the
 * scope. When the bridge ends before the scope closes, destroys every open stream's connection
 * and logs a warning with its exit code and the first line of its stderr; usine doesn't restart
 * it. Logs when the relay's socket first refuses the bridge. Closing the scope kills the bridge.
 */
export const startBridge = Effect.fn("SupervisorRelayChannel.startBridge")(function* (
  command: ChildProcess.Command,
  container: string,
  target: string,
) {
  yield* Effect.annotateCurrentSpan({ container });
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const handle = yield* spawner.spawn(command);
  const done = yield* Deferred.make<BridgeExit>();
  let exit = Option.none<BridgeExit>();
  const stderr = yield* handle.stderr.pipe(
    Stream.decodeText(),
    Stream.runFoldEffect(
      () => "",
      Effect.fnUntraced(function* (kept, text) {
        if (kept.length >= BRIDGE_STDERR_BYTES) return kept;
        const next = kept + text;
        if (!reportsRetry(kept) && reportsRetry(next))
          yield* Effect.logInfo(
            "The supervisor sandbox's model relay refused its bridge, which tries again",
            { container, retryMillis: BRIDGE_RETRY_MILLIS },
          );
        return next;
      }),
    ),
    Effect.orElseSucceed(() => ""),
    Effect.forkScoped,
  );
  yield* Effect.gen(function* () {
    const channel = yield* demultiplex(handle.stdout, handle.stdin, () =>
      connect({ path: target, allowHalfOpen: true }),
    ).pipe(Effect.annotateLogs({ container }));
    if (channel._tag === "ProtocolError") yield* handle.kill().pipe(Effect.ignore);
    const exitCode = yield* handle.exitCode.pipe(Effect.map(Number), Effect.option);
    const text = yield* Fiber.join(stderr);
    const ended: BridgeExit = {
      exitCode,
      stderr:
        text.split("\n").find((line) => line.trim() !== "" && line !== BRIDGE_RETRY_LINE) ?? "",
    };
    exit = Option.some(ended);
    yield* Effect.logWarning("The supervisor sandbox's model relay bridge ended", {
      container,
      exitCode: Option.getOrNull(exitCode),
      stderr: ended.stderr,
    });
    yield* Deferred.succeed(done, ended);
  }).pipe(Effect.forkScoped);
  yield* Effect.logInfo("Started the supervisor sandbox's model relay bridge", { container });
  const bridge: RelayBridge = { ended: Deferred.await(done), exit: Effect.sync(() => exit) };
  return bridge;
});

/** The route of a relay whose harness calls no model through it. */
export const noModelRoute: ModelRoute = {
  credential: () => Effect.succeedNone,
  request: () =>
    Effect.fail(
      ModelRouteError.make({ message: "This sandbox's harness calls no model through the relay" }),
    ),
};

/** Runs a container runtime command, such as `exec`, and returns its output. */
type RuntimeCommand = (
  args: ReadonlyArray<string>,
) => Effect.Effect<CommandResult, { readonly message: string }>;

const unavailableBecause = (action: string) => (error: { readonly message: string }) =>
  SupervisorUnavailable.make({ message: `Can't ${action}: ${error.message}` });

/**
 * Connects the model relay of the running sandbox `container` for the scope: serves the relay for
 * `model` through `route` on a socket in a new temporary directory of mode 0700, which no
 * container mounts, starts the bridge, and waits until the relay accepts the harness's
 * connections inside the sandbox. Fails with the bridge's exit when it ends first.
 */
export const connectRelay = Effect.fn("SupervisorRelayChannel.connect")(function* (options: {
  readonly runtime: ContainerRuntime;
  readonly container: string;
  readonly route: ModelRoute;
  readonly model: ModelId;
  readonly limits: SupervisorLimits;
  readonly run: RuntimeCommand;
}) {
  const fs = yield* FileSystem.FileSystem;
  // A socket path has a short length limit, so the relay's directory is in the system's.
  const directory = yield* fs
    .makeTempDirectoryScoped({ prefix: "usine-supervisor-" })
    .pipe(Effect.mapError(unavailableBecause("create the model relay's directory")));
  const socket = `${directory}/model.sock`;
  // A model response streams for as long as the turn's longest answer.
  const server = yield* NodeHttpServer.make(modelRelayServer, { path: socket }).pipe(
    Effect.mapError(unavailableBecause("serve the model relay")),
  );
  yield* server.serve(relayModelRequest(options.route, options.model, options.limits));
  const bridge = yield* startBridge(
    ChildProcess.make(options.runtime, bridgeArguments(options.runtime, options.container), {
      forceKillAfter: "2 seconds",
    }),
    options.container,
    socket,
  ).pipe(Effect.mapError(unavailableBecause("start the model relay's bridge")));
  const started = options
    .run(["exec", options.container, "node", "-e", RELAY_PROBE, String(MODEL_RELAY_PORT)])
    .pipe(
      Effect.filterOrFail(({ exitCode }) => exitCode === 0),
      Effect.tapError(() =>
        Effect.logInfo("Waiting for the supervisor sandbox's model relay to start", {
          container: options.container,
        }),
      ),
      Effect.retry({ schedule: Schedule.spaced("200 millis") }),
      Effect.timeout(RELAY_START_TIMEOUT),
      Effect.mapError(() =>
        SupervisorUnavailable.make({
          message: `The supervisor sandbox's model relay didn't start within ${RELAY_START_TIMEOUT}`,
        }),
      ),
    );
  const bridgeEnded = bridge.ended.pipe(
    Effect.flatMap((exit) =>
      Effect.fail(
        SupervisorUnavailable.make({
          message: `The supervisor sandbox's model relay didn't start: ${describeBridgeExit(exit)}`,
        }),
      ),
    ),
  );
  yield* Effect.raceFirst(started, bridgeEnded);
  return bridge;
});

/**
 * Fails with the cause unless a request from inside `container` gets the model relay's refusal.
 * The cause includes the bridge's exit when the bridge has ended.
 */
export const checkRelay = Effect.fn("SupervisorRelayChannel.check")(function* (
  run: RuntimeCommand,
  runtime: ContainerRuntime,
  container: string,
  bridge: RelayBridge,
) {
  const answered = yield* run([
    "exec",
    container,
    "node",
    "-e",
    RELAY_REQUEST_PROBE,
    String(MODEL_RELAY_PORT),
    RELAY_CHECK_PATH,
  ]).pipe(Effect.mapError(unavailableBecause("check the model relay")));
  if (answered.exitCode === 0)
    return yield* Effect.logInfo("The supervisor sandbox reached the model relay", { container });
  const request = answered.stderr.trim().split("\n")[0] || `exit code ${String(answered.exitCode)}`;
  const ended = yield* bridge.exit;
  const cause = Option.match(ended, {
    onNone: () => request,
    onSome: (exit) => `${request}; ${describeBridgeExit(exit)}`,
  });
  yield* Effect.logWarning("The supervisor sandbox can't reach the model relay", {
    container,
    runtime,
    cause,
  });
  return yield* SupervisorUnavailable.make({
    message: `the sandbox can't reach the model relay: ${cause}`,
  });
});
