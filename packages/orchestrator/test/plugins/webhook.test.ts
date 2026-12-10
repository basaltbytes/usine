import { assert, describe, it } from "@effect/vitest";
// This synchronous Node crypto boundary signs the test deliveries as the tools do.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { createHmac } from "node:crypto";
import { StreamName } from "@usine/core/plugin";
import { SecretId } from "@usine/plugin/host";
import { Sources } from "@usine/plugin/source";
import {
  DeliveryRefused,
  type WebhookDeclaration,
  type WebhookDelivery,
} from "@usine/plugin/webhook";
import { DateTime, Effect, Fiber, Layer, Option, Redacted, Ref, Schema } from "effect";
import { TestClock } from "effect/testing";
import { PluginSupervisor, TriggerSources } from "../../src/plugins/supervisor.ts";
import { SourceFailures } from "../../src/plugins/source/failures.ts";
import { deliveryHeaders, verifySignature } from "../../src/plugins/webhook/webhook.ts";
import { instanceWith, supervisedRuntime, testPlugin, testSource } from "./support.ts";

const secret = Redacted.make("webhook-secret");
const encoder = new TextEncoder();

const hmac: WebhookDeclaration = {
  signature: {
    scheme: "hmac-sha256",
    header: "x-hub-signature-256",
    prefix: Option.some("sha256="),
    secret: SecretId.make("webhook_secret"),
  },
  maxBody: 1024,
};

const bearer: WebhookDeclaration = {
  signature: { scheme: "bearer", secret: SecretId.make("token") },
  maxBody: 1024,
};

const signed = (body: string) =>
  `sha256=${createHmac("sha256", Redacted.value(secret)).update(body).digest("hex")}`;

describe("verifySignature", () => {
  it.effect("verifies an HMAC over the raw bytes, not over the parsed and re-serialized body", () =>
    Effect.gen(function* () {
      const raw = '{\n  "repository": { "full_name": "acme/demo" },\n  "title": "été 🛶"\n}';
      const headers = { "x-hub-signature-256": signed(raw) };
      const Json = Schema.fromJsonString(Schema.Json);
      const parsed = yield* Schema.decodeEffect(Json)(raw);
      const reserialized = yield* Schema.encodeEffect(Json)(parsed);
      const results = yield* Effect.forEach(
        [
          [headers, raw],
          [headers, reserialized],
          [{ "x-hub-signature-256": signed(raw).slice("sha256=".length) }, raw],
          [{ "x-hub-signature-256": "sha256=zz" }, raw],
          [{}, raw],
        ] as const,
        ([sent, body]) => verifySignature(hmac, sent, encoder.encode(body), secret),
      );
      assert.deepStrictEqual(results, [true, false, false, false, false]);
    }),
  );

  it.effect("verifies a bearer token against the secret", () =>
    Effect.gen(function* () {
      const results = yield* Effect.forEach(
        [
          "Bearer webhook-secret",
          "Bearer webhook-secre",
          "Bearer webhook-secret2",
          "webhook-secret",
        ],
        (authorization) => verifySignature(bearer, { authorization }, encoder.encode("{}"), secret),
      );
      assert.deepStrictEqual(results, [true, false, false, false]);
    }),
  );

  it("gives the plugin the headers without the signature and Authorization", () => {
    assert.deepStrictEqual(
      deliveryHeaders(hmac, {
        "x-hub-signature-256": "sha256=00",
        authorization: "Bearer token",
        "x-github-event": "issues",
      }),
      { "x-github-event": "issues" },
    );
  });
});

const delivery = (body: string): WebhookDelivery => ({
  headers: {},
  body: encoder.encode(body),
  receivedAt: DateTime.makeUnsafe(0),
});

describe("TriggerSources.delivered", () => {
  it.effect("hands a delivery to the source, and bounds it at two seconds", () =>
    Effect.gen(function* () {
      const received = yield* Ref.make<ReadonlyArray<string>>([]);
      const decoder = new TextDecoder();
      const plugin = testPlugin("ticket", {
        secrets: [{ id: SecretId.make("token"), description: "The token", required: true }],
        webhook: Option.some(bearer),
        layer: Layer.succeed(Sources, {
          source: Option.some(
            testSource([StreamName.make("ticket.ping")], () => Effect.never, {
              delivered: Option.some(({ body }) => {
                const text = decoder.decode(body);
                if (text === "refused") return Effect.fail(DeliveryRefused.make({ message: "No" }));
                if (text === "stuck") return Effect.never;
                return Ref.update(received, (bodies) => [...bodies, text]);
              }),
            }),
          ),
        }),
      });
      const instance = yield* instanceWith([]);
      const { layer } = supervisedRuntime([plugin], instance);
      yield* Effect.gen(function* () {
        yield* Effect.forkScoped((yield* PluginSupervisor).run);
        for (let turn = 0; turn < 50; turn++) yield* Effect.yieldNow;
        const sources = yield* TriggerSources;
        yield* sources.delivered(plugin.name, delivery("opened"));
        const bodies = yield* Ref.get(received);
        assert.deepStrictEqual(bodies, ["opened"]);
        const refused = yield* Effect.flip(sources.delivered(plugin.name, delivery("refused")));
        assert.strictEqual(refused._tag, "DeliveryRefused");
        const pending = yield* sources
          .delivered(plugin.name, delivery("stuck"))
          .pipe(Effect.flip, Effect.forkChild);
        yield* TestClock.adjust("2 seconds");
        const stuck = yield* Fiber.join(pending);
        assert.strictEqual(
          stuck._tag === "SourceHandlerError" ? stuck.reason : stuck._tag,
          "timeout",
        );
        const failures = yield* SourceFailures.use(({ current }) => current);
        assert.deepStrictEqual(
          failures.map(({ failure }) => failure.key),
          ["supervisor:handler:delivered"],
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
  );
});
