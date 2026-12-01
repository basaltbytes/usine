import { NodeHttpClient, NodeHttpServer, NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { ModelId } from "@usine/core/agent/brain";
import { SupervisorLimits } from "@usine/core/worker";
import { Effect, FileSystem, Fiber, Layer, Queue, References, Sink, Stream, type Cause } from "effect";
import { modelRelayServer, relayModelRequest } from "../../src/supervisor/model-relay.ts";
import { demultiplex, encodeFrame, FrameType } from "../../src/supervisor/relay-channel.ts";
import type { ModelRoute } from "../../src/supervisor/route.ts";
import { fakeBridge, httpRequest } from "./relay-frames.ts";

const encoder = new TextEncoder();
const PATH = "/anthropic-messages/v1/messages";
const services = Layer.mergeAll(NodeServices.layer, NodeHttpClient.layerUndici);
const relayServer = (route: ModelRoute) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "usine-relay-" });
    const socket = `${directory}/model.sock`;
    const server = yield* NodeHttpServer.make(modelRelayServer, { path: socket });
    yield* server.serve(relayModelRequest(route, ModelId.make("m"), SupervisorLimits.make({})));
    return socket;
  });
const endlessRoute = (started: Array<string>, cancelled: Array<string>): ModelRoute => ({
  credential: () => Effect.succeedSome("api-key"),
  request: (_s, _p, body) =>
    Effect.sync(() => {
      started.push(body);
      return new Response(
        Stream.toReadableStream(
          Stream.concat(Stream.make(encoder.encode("data: 1\n\n")), Stream.never).pipe(
            Stream.ensuring(Effect.sync(() => cancelled.push(body))),
          ),
        ),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }),
});
const waitUntil = (f: () => boolean) =>
  Effect.sleep("10 millis").pipe(Effect.repeat({ until: f }), Effect.timeout("10 seconds"));

describe("probes", () => {
  it.live("PA: a stream ID reused after reset", () =>
    Effect.gen(function* () {
      const started: Array<string> = [];
      const cancelled: Array<string> = [];
      const socket = yield* relayServer(endlessRoute(started, cancelled));
      const bridge = yield* fakeBridge;
      const channel = yield* demultiplex(bridge.input, bridge.output, socket).pipe(Effect.forkScoped);
      yield* bridge.open(1, httpRequest(PATH, '{"model":"m","n":"first"}'));
      yield* waitUntil(() => started.length === 1);
      // reset 1, open 1 again with a request, in one chunk
      yield* bridge.send(
        Buffer.concat([
          encodeFrame(FrameType.reset, 1),
          encodeFrame(FrameType.open, 1),
          encodeFrame(FrameType.data, 1, httpRequest(PATH, '{"model":"m","n":"second"}')),
        ]),
      );
      yield* waitUntil(() => started.length === 2 && cancelled.length >= 1);
      yield* Effect.sleep("300 millis");
      const hostFrames = bridge.received.map(({ type, stream }) => [type, stream]);
      console.log("PA host frames", JSON.stringify(hostFrames));
      yield* bridge.close;
      const ended = yield* Fiber.join(channel);
      yield* Effect.sleep("1 second");
      console.log("PA channel", JSON.stringify(ended), "started", started, "cancelled", cancelled);
    }).pipe(Effect.scoped, Effect.provide(services)),
  30_000);

  it.live("PB: refused opens while the container reads nothing", () =>
    Effect.gen(function* () {
      const started: Array<string> = [];
      const cancelled: Array<string> = [];
      const socket = yield* relayServer(endlessRoute(started, cancelled));
      const input = yield* Queue.unbounded<Uint8Array, Cause.Done>();
      // The container reads nothing that the host sends.
      const output = process.env.READS === "1" ? Sink.forEach((_: Uint8Array) => Effect.void) : Sink.forEach((_: Uint8Array) => Effect.never);
      yield* demultiplex(Stream.fromQueue(input), output, socket).pipe(Effect.forkScoped);
      for (let s = 1; s <= 8; s++) {
        yield* Queue.offer(input, encodeFrame(FrameType.open, s));
        yield* Queue.offer(input, encodeFrame(FrameType.data, s, httpRequest(PATH, `{"model":"m","n":${s}}`)));
      }
      yield* waitUntil(() => started.length === 8);
      globalThis.gc?.();
      const before = process.memoryUsage().heapUsed + process.memoryUsage().arrayBuffers;
      const N = 300_000;
      for (let s = 9; s < 9 + N; s++) {
        yield* Queue.offer(input, encodeFrame(FrameType.open, s));
        yield* Queue.offer(input, encodeFrame(FrameType.reset, s));
        if (s % 10000 === 0) yield* Effect.yieldNow;
      }
      yield* Effect.sleep("2 seconds");
      globalThis.gc?.();
      const after = process.memoryUsage().heapUsed + process.memoryUsage().arrayBuffers;
      console.log("PB retained MiB after", N, "refused opens:", ((after - before) / 1024 ** 2).toFixed(1));
    }).pipe(Effect.scoped, Effect.provide(services), Effect.provideService(References.MinimumLogLevel, "Error")),
  120_000);
});
