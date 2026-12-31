// @module-tag timing
import { NodeHttpServer } from "@effect/platform-node";
import { assert, it } from "@effect/vitest";
import { AttemptId } from "@usine/core/attempt";
import { InstanceId } from "@usine/core/instance";
import { PullRequestNumber } from "@usine/core/item";
import { LoopName } from "@usine/core/loop";
import { CommitSha, RepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { type EffectContext, EffectHandlers, EffectKey, EffectName } from "@usine/plugin/effect";
import { PluginHttp, SecretId } from "@usine/plugin/host";
import { manifestJson } from "@usine/plugin/manifest";
import { testLayer } from "@usine/plugin/testing";
import { TestClock } from "effect/testing";
import { Clock, Effect, Fiber, Option, Result, Schema } from "effect";
import {
  HttpServer,
  HttpServerRequest,
  HttpServerResponse,
  HttpClient,
  HttpClientError,
  HttpClientResponse,
} from "effect/http";
import { webhookPlugin } from "../src/plugin.ts";

const context: EffectContext = {
  instance: InstanceId.make("00000000-0000-4000-8000-000000000001"),
  run: {
    id: RunId.make("source"),
    loop: LoopName.make("implement"),
    attempt: AttemptId.make("first"),
  },
  moment: "handed_off",
  key: EffectKey.make("delivery-key"),
  outcome: Option.none(),
  item: Option.none(),
  workRepository: RepositoryName.make("example/repo"),
  pullRequest: Option.some(PullRequestNumber.make(42)),
  handoff: Option.some({
    fixRun: RunId.make("fix-run"),
    fixLoop: LoopName.make("fix"),
    head: CommitSha.make("a".repeat(40)),
    reason: "CI failed",
  }),
  openedIssues: [],
  outputs: Effect.succeed([]),
};

it.effect("only admin settings accept URLs, restricted to HTTPS or loopback", () =>
  Effect.gen(function* () {
    const manifest = yield* manifestJson(webhookPlugin);
    assert.strictEqual(manifest.effects?.[0]?.name, "webhook.post");
    assert.isTrue(
      Option.isNone(
        Schema.decodeOption(webhookPlugin.settings)({
          endpoints: { ops: { url: "http://example.org" } },
        }),
      ),
    );
    const spec = webhookPlugin.effects?.[0];
    assert(spec !== undefined);
    for (const key of ["url", "headers", "secret"])
      assert.isTrue(
        Option.isNone(
          Schema.decodeOption(spec.args)(
            { endpoint: "ops", [key]: "blocked" },
            { onExcessProperty: "error" },
          ),
        ),
      );
  }),
);

it.live("sends a handoff, retries a 500 three times with one delivery key and stops at a 400", () =>
  Effect.gen(function* () {
    const requests: Array<{
      key: unknown;
      origin: unknown;
      authorization: unknown;
      method: unknown;
      body: string;
    }> = [];
    const server = yield* HttpServer.HttpServer;
    assert(server.address._tag !== "UnixPathAddress");
    const { port } = server.address;
    yield* server.serve(
      Effect.gen(function* () {
        const req = yield* HttpServerRequest.HttpServerRequest;
        const body = yield* req.text.pipe(Effect.orDie);
        requests.push({
          key: req.headers["usine-delivery"],
          origin: req.headers["usine-origin"],
          authorization: req.headers.authorization,
          method: req.method,
          body,
        });
        if (requests.length === 7)
          return HttpServerResponse.empty({ status: 302, headers: { location: "/elsewhere" } });
        return HttpServerResponse.empty({
          status: requests.length <= 4 ? 500 : requests.length === 5 ? 200 : 400,
        });
      }),
    );
    const secret = SecretId.make("ops_token");
    const settings = yield* Schema.decodeEffect(webhookPlugin.settings)({
      endpoints: {
        ops: { url: `http://127.0.0.1:${port}/notify`, auth: { scheme: "bearer", secret } },
      },
    });
    const http = yield* HttpClient.HttpClient;
    yield* Effect.gen(function* () {
      const restricted = yield* PluginHttp;
      const failure = yield* Effect.flip(restricted.get("https://other.invalid"));
      assert.include(failure.message, "egress");
      const handler = (yield* EffectHandlers).get(EffectName.make("webhook.post"));
      assert(handler !== undefined);
      const plan = webhookPlugin.effects?.[0]?.plan;
      assert(plan !== undefined);
      const bound = plan.bind({ endpoint: "ops" }, context);
      assert(Result.isSuccess(bound));
      const send = handler.apply(bound.success, context);
      assert.include((yield* Effect.flip(send)).message, "500");
      assert.strictEqual(requests.length, 4);
      yield* send;
      assert.include((yield* Effect.flip(send)).message, "400");
      assert.include((yield* Effect.flip(send)).message, "302");
      assert.strictEqual(requests.length, 7);
      for (const request of requests) {
        assert.strictEqual(request.method, "POST");
        assert.strictEqual(request.key, context.key);
        assert.strictEqual(request.origin, context.instance);
        assert.strictEqual(request.authorization, "Bearer token");
        assert.include(request.body, '"fixRun":"fix-run"');
        assert.include(request.body, '"pullRequest":42');
      }
    }).pipe(
      Effect.provide(
        testLayer(webhookPlugin, { settings, secrets: new Map([[secret, "token"]]), http }),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([
  ["timeout", [0, 10_250]],
  ["transport error", [0, 250]],
  ["three 503 responses", [0, 250, 750, 1_750]],
] as const)("retries a webhook after %s at the scheduled times", ([failure, expected]) =>
  Effect.gen(function* () {
    const times: Array<number> = [];
    const http = HttpClient.make((request) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        times.push(now);
        if (times.length === 1) {
          if (failure === "timeout") return yield* Effect.never;
          if (failure === "transport error")
            return yield* new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({ request }),
            });
        }
        const status = failure === "three 503 responses" && times.length <= 3 ? 503 : 204;
        return HttpClientResponse.fromWeb(request, new Response(null, { status }));
      }),
    );
    const settings = yield* Schema.decodeEffect(webhookPlugin.settings)({
      endpoints: { ops: { url: "https://ops.example.org/notify" } },
    });
    yield* Effect.gen(function* () {
      const handler = (yield* EffectHandlers).get(EffectName.make("webhook.post"));
      assert(handler !== undefined);
      const plan = webhookPlugin.effects?.[0]?.plan;
      assert(plan !== undefined);
      const bound = plan.bind({ endpoint: "ops" }, context);
      assert(Result.isSuccess(bound));
      const delivery = yield* Effect.forkScoped(handler.apply(bound.success, context));
      yield* TestClock.adjust("11 seconds");
      assert.deepStrictEqual(times, [...expected]);
      yield* Fiber.join(delivery);
    }).pipe(Effect.provide(testLayer(webhookPlugin, { settings, http })));
  }).pipe(Effect.scoped),
);
