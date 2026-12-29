import { NodeFileSystem } from "@effect/platform-node";
import { assert, it } from "@effect/vitest";
import { SeatRequest, SupervisorPlacement } from "@usine/agents/supervisor";
import { Harness, ModelId } from "@usine/core/agent/brain";
import { AgentSessionId } from "@usine/core/agent/session";
import {
  ContainerImage,
  ContainerScratchMib,
  MessageSizeMib,
  SupervisorLimits,
} from "@usine/core/worker";
import { Context, Effect, FileSystem, Layer, Option, Schema, Stream } from "effect";
import { containerSandboxLayer } from "../../src/supervisor/container.ts";
import { fakeBridge, httpRequest, statusOf } from "./relay-frames.ts";
import { podman, gatewayRoute } from "./runtime-fixture.ts";

it.live(
  "passes configured message and conversation limits to the supervisor seat and its model relay",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      const forwarded: Array<string> = [];
      const bridge = yield* fakeBridge;
      const context = yield* Layer.build(
        containerSandboxLayer({
          root,
          image: ContainerImage.make("docker.io/library/node:22-slim"),
          configured: Stream.make(true),
          runtime: Option.some("podman"),
          limits: SupervisorLimits.make({
            protocolFrameMib: MessageSizeMib.make(9),
            modelRequestMib: MessageSizeMib.make(1),
            conversationSizeMib: ContainerScratchMib.make(73),
          }),
          route: gatewayRoute({
            credential: () => Effect.succeedNone,
            request: (_slot, _path, body) =>
              Effect.sync(() => {
                forwarded.push(body);
                return new Response("ok");
              }),
          }),
        }).pipe(
          Layer.provide(
            podman([], [], {
              starts: true,
              bridge: (conversation) =>
                conversation === "configured-limits" ? bridge.answer : "hang",
            }),
          ),
        ),
      );
      const seat = yield* Context.get(context, SupervisorPlacement).open(
        SeatRequest.make({
          model: ModelId.make("m"),
          conversation: AgentSessionId.make("configured-limits"),
          harness: Harness.make("codex"),
          sources: [],
        }),
      );
      assert.strictEqual(seat.protocolFrameMib, 9);
      assert.deepStrictEqual(seat.conversationSizeMib, Option.some(73));
      const body = '{"model":"m"}';
      const oversized = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Json))({
        model: "m",
        input: "x".repeat(2 * 1024 ** 2),
      });
      // Each request arrives as the relay main sends it, on its own stream of the relay channel.
      const statuses = yield* Effect.forEach([body, oversized], (text, index) =>
        bridge
          .open(index + 1, httpRequest("/openai-responses/v1/responses", text))
          .pipe(Effect.andThen(bridge.responseOf(index + 1)), Effect.map(statusOf)),
      );
      assert.deepStrictEqual(statuses, [200, 413]);
      assert.deepStrictEqual(forwarded, [body]);
    }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer)),
);
