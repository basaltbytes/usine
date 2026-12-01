import { connect, createServer as createNetServer } from "node:net";
import { NodeHttpClient, NodeHttpServer, NodeServices } from "@effect/platform-node";
import { describe, it } from "@effect/vitest";
import { ModelId } from "@usine/core/agent/brain";
import { SupervisorLimits } from "@usine/core/worker";
import { type Cause, Effect, FileSystem, Layer, References, Schedule, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { modelRelayServer, relayModelRequest } from "../../src/supervisor/model-relay.ts";
import { bridgeMain, relayMainArguments, startBridge } from "../../src/supervisor/relay-channel.ts";

const services = Layer.mergeAll(NodeServices.layer, NodeHttpClient.layerUndici);
const decodePort = Schema.decodeUnknownOption(Schema.Struct({ port: Schema.Int }));
const freePort = Effect.callback<{ readonly port: number }, Cause.NoSuchElementError>((resume) => {
  const server = createNetServer();
  server.listen(0, "127.0.0.1", () => {
    const address = decodePort(server.address());
    server.close(() => resume(Effect.fromOption(address)));
  });
});
const probe = (port: number) =>
  Effect.callback<void, Error>((resume) => {
    const socket = connect(port, "127.0.0.1");
    socket.on("connect", () => { socket.destroy(); resume(Effect.void); });
    socket.on("error", (error) => resume(Effect.fail(error)));
  });
const connectClose = (port: number) =>
  Effect.callback<void>((resume) => {
    const socket = connect(port, "127.0.0.1");
    socket.on("connect", () => { socket.destroy(); });
    socket.on("close", () => resume(Effect.void));
    socket.on("error", () => undefined);
  });

describe("probe2", () => {
  it.live("end to end: refused streams while the relay main reads nothing from the bridge", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "usine-relay-" });
      const target = `${directory}/model.sock`;
      const server = yield* NodeHttpServer.make(modelRelayServer, { path: target });
      yield* server.serve(relayModelRequest({ credential: () => Effect.succeedSome("api-key"), request: () => Effect.sync(() => new Response(Stream.toReadableStream(Stream.fromIterable(Array.from({ length: 512 }, () => new Uint8Array(65536).fill(97))).pipe(Stream.tap(() => Effect.sync(() => { (globalThis as any).pulled = ((globalThis as any).pulled ?? 0) + 1; })))), { status: 200, headers: { "content-type": "text/event-stream" } })) }, ModelId.make("m"), SupervisorLimits.make({})));
      const bridgeSocket = `${directory}/relay.sock`;
      const { port } = yield* freePort;
      yield* spawner.spawn(ChildProcess.make("node", relayMainArguments(port, bridgeSocket, 10_000), { stdin: "ignore", stdout: "ignore", stderr: "inherit" }));
      yield* startBridge(ChildProcess.make("node", bridgeMain(bridgeSocket), { stderr: "pipe" }), "probe", target);
      yield* probe(port).pipe(Effect.retry(Schedule.spaced("50 millis")), Effect.timeout("10 seconds"));
      yield* Effect.sleep("200 millis");
      // A client that pipelines refused requests and reads none of the answers.
      const stuck = connect(port, "127.0.0.1");
      stuck.pause();
      const one = "GET /nothing HTTP/1.1\r\nHost: relay\r\n\r\n";
      yield* Effect.callback<void>((resume) => { stuck.on("connect", () => resume(Effect.void)); });
      const body = '{"model":"m"}';
      if (process.env.STUCK === "1") stuck.write(`POST /anthropic-messages/v1/messages HTTP/1.1\r\nHost: relay\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
      yield* Effect.sleep("5 seconds");
      globalThis.gc?.();
      const before = process.memoryUsage();
      const N = Number(process.env.PN ?? 20000);
      const t0 = Date.now();
      yield* Effect.forEach(Array.from({ length: N }), () => connectClose(port), { concurrency: 16, discard: true });
      yield* Effect.sleep("3 seconds");
      globalThis.gc?.();
      const after = process.memoryUsage();
      console.log("E2E", N, "connections in", Date.now() - t0, "ms; host heap+buffers growth MiB:",
        ((after.heapUsed + after.arrayBuffers - before.heapUsed - before.arrayBuffers) / 1024 ** 2).toFixed(1));
      console.log("E2E pulled chunks of 64KiB:", (globalThis as any).pulled);
      stuck.destroy();
    }).pipe(Effect.scoped, Effect.provide(services), Effect.provideService(References.MinimumLogLevel, (process.env.LVL ?? "Error") as any)),
  180_000);
});
