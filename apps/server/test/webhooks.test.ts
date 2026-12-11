// This synchronous Node crypto boundary requires native key and cipher operations.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { createHmac } from "node:crypto";
import { UsineConfig } from "@usine/config/factory";
import { LoadedInstance } from "@usine/config/instance";
import { SourceHandlerError } from "@usine/orchestrator/plugins/supervisor";
import { definePlugin, PluginName } from "@usine/plugin";
import { SecretId } from "@usine/plugin/host";
import { Operations } from "@usine/plugin/operation";
import { Sources } from "@usine/plugin/source";
import { DeliveryRefused, type WebhookDelivery } from "@usine/plugin/webhook";
import { gitHubPlugin } from "@usine/plugin-github";
import { ConfigProvider, Effect, Layer, Option, Ref, Schema } from "effect";
import { HttpRouter } from "effect/http";
import { assert, it } from "vitest";
import { webhookEndpoint } from "../src/webhooks.ts";

/** The instance whose `plugins` table is `plugins`, as `usine.yaml` writes it. */
const instance = (plugins: Readonly<Record<string, Schema.JsonObject>>) =>
  Effect.map(Schema.decodeEffect(UsineConfig)({ version: 1, repos: [], plugins }), (config) =>
    LoadedInstance.make({
      config,
      agents: [],
      loops: [],
      invalidAgents: [],
      quarantinedLoops: [],
      warnings: [],
    }),
  );

/** Gives the webhook routes an environment of `env`, read again at each request. */
const withEnv = (env: Record<string, string>) =>
  HttpRouter.provideRequest(
    Layer.succeed(
      ConfigProvider.ConfigProvider,
      ConfigProvider.make((path) =>
        Effect.suspend(() => ConfigProvider.fromEnvRecord(env).load(path)),
      ),
    ),
  );

const bearerToken = "ticket-token";

/**
 * A plugin whose tool sends its deliveries with a bearer token, read from its `token` secret, and
 * whose first secret is an API key.
 */
const ticketPlugin = definePlugin({
  name: PluginName.make("ticket"),
  settings: Schema.Struct({}),
  secrets: [
    { id: SecretId.make("api_key"), description: "The API key", required: true },
    { id: SecretId.make("token"), description: "The delivery token", required: true },
  ],
  egress: [],
  uses: [],
  streams: [],
  factoryEvents: [],
  messages: [],
  webhook: Option.some({
    signature: { scheme: "bearer", secret: SecretId.make("token") },
    maxBody: 64,
  }),
  operations: [],
  checkSettings: Option.none(),
  layer: Layer.merge(Sources.none, Operations.none),
});

/** Another bearer plugin, whose token is its `key` secret. */
const alertPlugin = definePlugin({
  ...ticketPlugin,
  name: PluginName.make("alert"),
  secrets: [{ id: SecretId.make("key"), description: "The delivery token", required: true }],
  webhook: Option.some({
    signature: { scheme: "bearer", secret: SecretId.make("key") },
    maxBody: 64,
  }),
});

/** The variable of each secret of the plugins, as their entries map them. */
const entries = {
  ticket: {
    package: "usine-plugin-ticket",
    secrets: { api_key: "TICKET_API_KEY", token: "TICKET_TOKEN" },
  },
  alert: { package: "usine-plugin-alert", secrets: { key: "ALERT_TOKEN" } },
  quiet: { package: "usine-plugin-quiet" },
};

/** A plugin without a webhook. */
const quietPlugin = definePlugin({
  ...ticketPlugin,
  name: PluginName.make("quiet"),
  webhook: Option.none(),
});

it("hands a bearer delivery to its plugin and answers each refusal with its status", () => {
  const env = {
    TICKET_TOKEN: bearerToken,
    TICKET_API_KEY: "ticket-api-key",
    ALERT_TOKEN: "alert-token",
  };
  return Effect.runPromise(
    Effect.gen(function* () {
      const deliveries: Array<{ readonly plugin: string; readonly delivery: WebhookDelivery }> = [];
      const answer = yield* Ref.make<Effect.Effect<void, DeliveryRefused | SourceHandlerError>>(
        Effect.void,
      );
      const attached = yield* Ref.make<ReadonlySet<PluginName>>(new Set([ticketPlugin.name]));
      const loaded = yield* instance(entries);
      const routes = withEnv(env)(
        webhookEndpoint({
          instances: { get: Effect.succeed(loaded) },
          registry: {
            get: (name) =>
              Option.fromUndefinedOr(
                [ticketPlugin, alertPlugin, quietPlugin].find((plugin) => plugin.name === name),
              ),
          },
          sources: {
            takesDeliveries: (plugin) =>
              Effect.map(Ref.get(attached), (running) =>
                running.has(plugin) ? Option.some(true) : Option.none(),
              ),
            delivered: (plugin, delivery) =>
              Effect.sync(() => deliveries.push({ plugin, delivery })).pipe(
                Effect.andThen(answer.pipe(Ref.get, Effect.flatten)),
              ),
            attached: Ref.get(attached),
          },
        }),
      );
      const web = HttpRouter.toWebHandler(routes, { disableLogger: true });
      yield* Effect.addFinalizer(() => Effect.promise(() => web.dispose()));
      const post = (path: string, body: string, headers: Record<string, string> = {}) =>
        Effect.promise(() =>
          web.handler(
            new Request(`https://usine.example${path}`, { method: "POST", body, headers }),
          ),
        ).pipe(Effect.map(({ status }) => status));
      const bearer = { authorization: `Bearer ${bearerToken}`, "x-ticket-event": "opened" };
      const body = '{"ticket": 7}';

      const accepted = yield* post("/webhooks/ticket", body, bearer);
      assert.equal(accepted, 204);
      assert.equal(deliveries.length, 1);
      const [first] = deliveries;
      assert.equal(first?.plugin, "ticket");
      assert.equal(new TextDecoder().decode(first?.delivery.body), body);
      assert.equal(first?.delivery.headers["x-ticket-event"], "opened");
      assert.isUndefined(first?.delivery.headers.authorization);

      const refused = yield* Effect.forEach(
        [
          ["/webhooks/ticket", body, {}],
          ["/webhooks/ticket", body, { authorization: "Bearer wrong" }],
          ["/webhooks/ticket", body, { authorization: bearerToken }],
          // Each plugin's delivery is verified with its own delivery secret, and no other.
          ["/webhooks/ticket", body, { authorization: "Bearer alert-token" }],
          ["/webhooks/ticket", body, { authorization: "Bearer ticket-api-key" }],
          ["/webhooks/alert", body, bearer],
          ["/webhooks/ticket", "x".repeat(65), bearer],
          ["/webhooks/unknown", body, bearer],
          ["/webhooks/quiet", body, bearer],
          // The registry holds no github plugin here.
          ["/webhooks/github", body, bearer],
        ] as const,
        ([path, sent, headers]) => post(path, sent, headers),
      );
      assert.deepEqual(refused, [401, 401, 401, 401, 401, 401, 400, 404, 404, 404]);
      assert.equal(deliveries.length, 1);
      const alerted = yield* post("/webhooks/alert", body, { authorization: "Bearer alert-token" });
      assert.equal(alerted, 204);
      assert.deepEqual(
        deliveries.map(({ plugin }) => plugin),
        ["ticket", "alert"],
      );

      const handlerError = (reason: SourceHandlerError["reason"]) =>
        SourceHandlerError.make({
          plugin: Option.some(ticketPlugin.name),
          stream: Option.none(),
          handler: "delivered",
          reason,
          message: reason,
        });
      const answered = (failure?: DeliveryRefused | SourceHandlerError, running = true) =>
        Ref.set(answer, failure === undefined ? Effect.void : Effect.fail(failure)).pipe(
          Effect.andThen(Ref.set(attached, new Set(running ? [ticketPlugin.name] : []))),
          Effect.andThen(post("/webhooks/ticket", body, bearer)),
        );
      const failed = [
        yield* answered(DeliveryRefused.make({ message: "Not a ticket" })),
        yield* answered(handlerError("timeout")),
        // A running plugin without `delivered` takes no delivery; one that isn't running, later.
        yield* answered(handlerError("unavailable")),
        yield* answered(handlerError("unavailable"), false),
      ];
      assert.deepEqual(failed, [400, 503, 404, 503]);
      // A secret whose variable is empty refuses every delivery.
      env.TICKET_TOKEN = "";
      const unset = yield* answered();
      assert.equal(unset, 503);
    }).pipe(Effect.scoped),
  );
});

const githubSecret = "webhook-test-secret";
const signature = (body: string) =>
  `sha256=${createHmac("sha256", githubSecret).update(body).digest("hex")}`;

it("verifies a GitHub delivery with the secret that the github entry maps", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const deliveries: Array<string> = [];
      const sources = {
        delivered: (plugin: PluginName) => Effect.sync(() => void deliveries.push(plugin)),
        attached: Effect.succeed(new Set([gitHubPlugin.name])),
        takesDeliveries: () => Effect.succeedSome(true),
      };
      const registry = {
        get: (name: PluginName) =>
          Option.fromUndefinedOr(name === gitHubPlugin.name ? gitHubPlugin : undefined),
      };
      const mapped = yield* instance({
        github: {
          secrets: { webhook_secret: "USINE_GITHUB_WEBHOOK_SECRET" },
          webhooks: { mode: "endpoint", public_url: "https://usine.example.com" },
        },
      });
      const unmapped = yield* instance({});
      const current = yield* Ref.make(mapped);
      const web = HttpRouter.toWebHandler(
        withEnv({ USINE_GITHUB_WEBHOOK_SECRET: githubSecret })(
          webhookEndpoint({ instances: { get: Ref.get(current) }, registry, sources }),
        ),
        { disableLogger: true },
      );
      yield* Effect.addFinalizer(() => Effect.promise(() => web.dispose()));
      const body = '{"repository":{"full_name":"acme/demo"}}';
      const post = (sig: string) =>
        Effect.promise(() =>
          web.handler(
            new Request("https://usine.example.com/webhooks/github", {
              method: "POST",
              body,
              headers: { "x-hub-signature-256": sig, "x-github-event": "issues" },
            }),
          ),
        ).pipe(Effect.map(({ status }) => status));

      const signed = yield* post(signature(body));
      const forged = yield* post(signature("other"));
      // A reload that removes the mapping refuses the next delivery.
      yield* Ref.set(current, unmapped);
      const withoutSecret = yield* post(signature(body));
      assert.deepEqual([signed, forged, withoutSecret], [204, 401, 503]);
      assert.deepEqual(deliveries, ["github"]);
    }).pipe(Effect.scoped),
  ));

it("answers 404 without reading the body when the github source takes no delivery", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const deliveries: Array<string> = [];
      // The source of the github plugin outside `endpoint` mode runs without `delivered`.
      const sources = {
        delivered: (plugin: PluginName) => Effect.sync(() => void deliveries.push(plugin)),
        attached: Effect.succeed(new Set([gitHubPlugin.name])),
        takesDeliveries: () => Effect.succeedSome(false),
      };
      const registry = {
        get: (name: PluginName) =>
          Option.fromUndefinedOr(name === gitHubPlugin.name ? gitHubPlugin : undefined),
      };
      const mapped = yield* instance({
        github: {
          secrets: { webhook_secret: "USINE_GITHUB_WEBHOOK_SECRET" },
          webhooks: { mode: "deliveries" },
        },
      });
      // Every instance in `off` or `deliveries` mode that maps no secret.
      const unmapped = yield* instance({});
      const current = yield* Ref.make(mapped);
      const web = HttpRouter.toWebHandler(
        withEnv({ USINE_GITHUB_WEBHOOK_SECRET: githubSecret })(
          webhookEndpoint({ instances: { get: Ref.get(current) }, registry, sources }),
        ),
        { disableLogger: true },
      );
      yield* Effect.addFinalizer(() => Effect.promise(() => web.dispose()));
      const content = '{"repository":{"full_name":"acme/demo"}}';
      let pulled = 0;
      const post = Effect.suspend(() => {
        // Node needs `duplex` for a body stream, and the DOM's `RequestInit` doesn't declare it.
        const init: RequestInit & { readonly duplex: "half" } = {
          method: "POST",
          // A body that records each read; nothing is pulled until the body is read.
          body: new ReadableStream<Uint8Array>(
            {
              pull: (controller) => {
                pulled += 1;
                controller.enqueue(new TextEncoder().encode(content));
                controller.close();
              },
            },
            { highWaterMark: 0 },
          ),
          duplex: "half",
          headers: { "x-hub-signature-256": signature(content), "x-github-event": "issues" },
        };
        return Effect.promise(() =>
          web.handler(new Request("https://usine.example.com/webhooks/github", init)),
        );
      }).pipe(Effect.map(({ status }) => status));

      const withSecret = yield* post;
      yield* Ref.set(current, unmapped);
      const withoutSecret = yield* post;
      assert.deepStrictEqual([withSecret, withoutSecret], [404, 404]);
      assert.strictEqual(pulled, 0);
      assert.deepStrictEqual(deliveries, []);
    }).pipe(Effect.scoped),
  ));
