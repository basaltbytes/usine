import { jsonKey } from "@usine/core/json-key";
import { NodeHttpServer } from "@effect/platform-node";
import { TestClock } from "effect/testing";
// This synchronous Node crypto boundary requires native key and cipher operations.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { createHmac } from "node:crypto";
import { UsineConfig } from "@usine/config/factory";
import { LoadedInstance } from "@usine/config/instance";
import { RepositoryName } from "@usine/core/repository";
import { type GitHubApp, GitHubApiError } from "@usine/github/github-app";
import type { CurrentInstance } from "@usine/orchestrator/current-instance";
import { gitHubPluginName } from "@usine/github/items";
import { gitHubDelivered } from "@usine/orchestrator/plugins/bundled";
import { PluginRegistry } from "@usine/orchestrator/plugins/registry";
import { bundledPluginRegistry } from "@usine/orchestrator/runtime";
import { SourceHandlerError } from "@usine/orchestrator/plugins/supervisor";
import { WebhookHealth } from "@usine/orchestrator/webhooks";
import { definePlugin, PluginName } from "@usine/plugin";
import { SecretId } from "@usine/plugin/host";
import { Operations } from "@usine/plugin/operation";
import { Sources } from "@usine/plugin/source";
import { DeliveryRefused, type WebhookDelivery } from "@usine/plugin/webhook";
import {
  ConfigProvider,
  Context,
  Effect,
  Fiber,
  Layer,
  Option,
  Redacted,
  Ref,
  Schema,
  Stream,
  SubscriptionRef,
} from "effect";
import { HttpClient, HttpClientRequest, HttpRouter, HttpServerResponse } from "effect/http";
import { assert, it } from "vitest";
import { authenticatedRoutes } from "../src/auth/http.ts";
import { type WebhookServices, webhookEndpoint } from "../src/webhooks.ts";
import { authFixture } from "./auth/fixture.ts";

const secret = "webhook-test-secret";
const repository = RepositoryName.make("test/repo");
const instance = (mode: "off" | "deliveries" | "endpoint") =>
  Effect.gen(function* () {
    return LoadedInstance.make({
      config: yield* Schema.decodeEffect(UsineConfig)({
        version: 1,
        repos: [{ name: repository }],
        webhooks:
          mode === "endpoint"
            ? { mode, public_url: "https://usine.example/webhooks/github" }
            : { mode },
      }),
      agents: [],
      loops: [],
      invalidAgents: [],
      quarantinedLoops: [],
      warnings: [],
    });
  });
const signature = (body: string) =>
  `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
const send = (
  handler: (request: Request) => Promise<Response>,
  body: string,
  sig = signature(body),
  event = "issues",
) =>
  Effect.promise(() =>
    handler(
      new Request("https://usine.example/webhooks/github", {
        method: "POST",
        body,
        headers: { "x-hub-signature-256": sig, "x-github-event": event },
      }),
    ),
  );
const configured = ConfigProvider.fromUnknown({ USINE_GITHUB_WEBHOOK_SECRET: secret });

/** The re-reads that the GitHub source queued, and the secret the other plugins read. */
interface Delivering {
  readonly refresh?: (repository: RepositoryName) => Effect.Effect<void>;
}

/**
 * The webhook services of the bundled plugins over `instances`, where the GitHub source's
 * `delivered` handler queues its re-reads with `refresh`.
 */
const servicesOf = (
  instances: Pick<CurrentInstance["Service"], "get" | "changes">,
  health: WebhookHealth["Service"],
  app: Option.Option<Pick<GitHubApp["Service"], "configureWebhook">>,
  { refresh = () => Effect.void }: Delivering = {},
) =>
  Effect.gen(function* () {
    const bundled = yield* Layer.build(bundledPluginRegistry);
    const registry = Context.get(bundled, PluginRegistry);
    const delivered = gitHubDelivered({
      registered: Effect.map(instances.get, ({ config }) => config.repos.map(({ name }) => name)),
      signal: () => Effect.void,
      refresh,
    });
    return {
      instances,
      registry,
      sources: {
        delivered: (_plugin, delivery) => delivered(delivery),
        attached: Effect.succeed(new Set([gitHubPluginName])),
      },
      health,
      secret: () => Effect.succeedNone,
      app,
    } satisfies WebhookServices;
  });

const endpoint = (
  instances: { readonly get: Effect.Effect<LoadedInstance> },
  health: WebhookHealth["Service"],
  app: Pick<GitHubApp["Service"], "configureWebhook">,
  delivering?: Delivering,
) =>
  Effect.flatMap(
    servicesOf(
      { ...instances, changes: Stream.concat(Stream.fromEffect(instances.get), Stream.never) },
      health,
      Option.some(app),
      delivering,
    ),
    webhookEndpoint,
  );

it("verifies the raw body outside operator authentication and hints only current registered repositories", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const decodedValue8 = yield* instance("endpoint");
      const current = yield* Ref.make(decodedValue8);
      const hints: RepositoryName[] = [];
      const urls: string[] = [];
      const health = yield* WebhookHealth;
      const routes = yield* endpoint(
        { get: Ref.get(current) },
        health,
        {
          configureWebhook: (url) =>
            Effect.sync(() => {
              urls.push(url.href);
            }),
        },
        {
          refresh: (repository) =>
            Effect.sync(() => {
              hints.push(repository);
            }),
        },
      );
      assert.deepEqual(urls, ["https://usine.example/webhooks/github"]);
      const authentication = yield* authFixture();
      const auth = authenticatedRoutes(authentication);
      const web = HttpRouter.toWebHandler(
        Layer.merge(
          routes,
          HttpRouter.add("POST", "/api/private", HttpServerResponse.empty()).pipe(
            Layer.provide(auth.guard.layer),
          ),
        ),
        { disableLogger: true },
      );
      yield* Effect.addFinalizer(() => Effect.promise(() => web.dispose()));
      const privateResponse = yield* Effect.promise(() =>
        web.handler(new Request("https://usine.example/api/private", { method: "POST" })),
      );
      assert.equal(privateResponse.status, 401);
      const body = '{\n "repository": { "full_name": "Test/Repo" }, "title": "été 🛶"\n}';
      for (const sig of [
        "",
        "sha1=bad",
        "sha256=00",
        `sha256=${"00".repeat(32)}`,
        signature(`${body} `),
      ]) {
        assert.equal((yield* send(web.handler, body, sig)).status, 401);
      }

      assert.equal((yield* send(web.handler, "{bad json", "invalid")).status, 401);
      for (const bad of ["{bad json", "null", '{"repository":{"full_name":42}}']) {
        assert.equal((yield* send(web.handler, bad)).status, 400);
      }

      assert.equal((yield* send(web.handler, body, signature(body), "")).status, 400);
      assert.deepEqual(hints, []);
      yield* TestClock.adjust("10 minutes");
      const currentSilent = yield* health.silent;
      assert.isTrue(currentSilent);

      assert.equal((yield* send(web.handler, body)).status, 204);

      assert.equal((yield* send(web.handler, body)).status, 204);
      assert.deepEqual(hints, [repository, repository]);
      const nextSilent = yield* health.silent;
      assert.isFalse(nextSilent);
      for (const [payload, event] of [
        ["{}", "ping"],
        [body, "ping"],
        ["{}", "installation"],
        ['{"repository":{"full_name":"other/repo"}}', "push"],
      ] as const) {
        assert.equal((yield* send(web.handler, payload, signature(payload), event)).status, 204);
      }
      assert.equal(hints.length, 2);
      yield* Ref.update(current, (loaded) =>
        LoadedInstance.make({
          ...loaded,
          config: UsineConfig.make({ ...loaded.config, repos: [] }),
        }),
      );

      assert.equal((yield* send(web.handler, body)).status, 204);
      assert.equal(hints.length, 2);
    }).pipe(
      Effect.provide(WebhookHealth.layer.pipe(Layer.provideMerge(TestClock.layer()))),
      Effect.provideService(ConfigProvider.ConfigProvider, configured),
      Effect.scoped,
    ),
  ));

it("requires a nonempty secret only in endpoint mode and keeps the endpoint available after a hook API failure", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const health = yield* WebhookHealth;
      for (const mode of ["off", "deliveries"] as const) {
        const decodedValue7 = yield* instance(mode);
        const routes = yield* endpoint({ get: Effect.succeed(decodedValue7) }, health, {
          configureWebhook: () => Effect.die("Disabled endpoint must not configure the App"),
        }).pipe(
          Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown({})),
        );
        const web = HttpRouter.toWebHandler(routes, { disableLogger: true });
        yield* Effect.addFinalizer(() => Effect.promise(() => web.dispose()));

        assert.equal((yield* send(web.handler, "{}")).status, 404);
      }
      const app = {
        configureWebhook: () =>
          Effect.fail(
            GitHubApiError.make({
              operation: "configure-webhook",
              status: Option.some(403),
              message: "Forbidden",
            }),
          ),
      };
      for (const values of [{}, { USINE_GITHUB_WEBHOOK_SECRET: "" }]) {
        const decodedValue6 = yield* instance("endpoint");
        const failure = yield* endpoint({ get: Effect.succeed(decodedValue6) }, health, app).pipe(
          Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(values)),
          Effect.flip,
        );
        assert.equal(failure._tag, "WebhookConfigurationError");
      }
      const decodedValue5 = yield* instance("endpoint");
      const routes = yield* endpoint({ get: Effect.succeed(decodedValue5) }, health, app);
      const web = HttpRouter.toWebHandler(routes, { disableLogger: true });
      yield* Effect.addFinalizer(() => Effect.promise(() => web.dispose()));

      assert.equal((yield* send(web.handler, "{}", signature("{}"), "ping")).status, 204);
    }).pipe(
      Effect.provide(WebhookHealth.layer.pipe(Layer.provideMerge(TestClock.layer()))),
      Effect.provideService(ConfigProvider.ConfigProvider, configured),
      Effect.scoped,
    ),
  ));

it("bounds startup hook configuration and request bodies on the Node HTTP server", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const health = yield* WebhookHealth;
      const decodedValue4 = yield* instance("endpoint");
      const starting = yield* endpoint({ get: Effect.succeed(decodedValue4) }, health, {
        configureWebhook: () => Effect.never,
      }).pipe(Effect.forkChild);
      yield* TestClock.adjust("30 seconds");
      const routes = yield* Fiber.join(starting);
      const server = HttpRouter.serve(routes).pipe(Layer.provideMerge(NodeHttpServer.layerTest));
      yield* Effect.gen(function* () {
        const client = yield* HttpClient.HttpClient;
        const oversized = jsonKey({
          unused: "x".repeat(25 * 1024 * 1024),
        });
        for (const [body, status] of [
          [oversized, 400],
          ["{}", 204],
        ] as const) {
          const response = yield* client.execute(
            HttpClientRequest.post("/webhooks/github").pipe(
              HttpClientRequest.bodyText(body),
              HttpClientRequest.setHeaders({
                "x-hub-signature-256": signature(body),
                "x-github-event": "ping",
              }),
            ),
          );
          assert.equal(response.status, status);
        }
      }).pipe(Effect.provide(server));
    }).pipe(
      Effect.provide(WebhookHealth.layer.pipe(Layer.provideMerge(TestClock.layer()))),
      Effect.provideService(ConfigProvider.ConfigProvider, configured),
      Effect.scoped,
    ),
  ));

it("switches a running endpoint between modes and public URLs without rebuilding the server", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const decodedValue3 = yield* instance("off");
      const current = yield* SubscriptionRef.make(decodedValue3);
      const hints: RepositoryName[] = [];
      const urls: string[] = [];
      const health = yield* WebhookHealth;
      const services = yield* servicesOf(
        { get: SubscriptionRef.get(current), changes: SubscriptionRef.changes(current) },
        health,
        Option.some({
          configureWebhook: (url: URL) =>
            Effect.sync(() => {
              urls.push(url.href);
            }),
        }),
        {
          refresh: (repository) =>
            Effect.sync(() => {
              hints.push(repository);
            }),
        },
      );
      const routes = yield* webhookEndpoint(services);
      const web = HttpRouter.toWebHandler(routes, { disableLogger: true });
      yield* Effect.addFinalizer(() => Effect.promise(() => web.dispose()));
      const body = jsonKey({
        repository: { full_name: repository },
      });

      assert.equal((yield* send(web.handler, body)).status, 404);
      yield* TestClock.adjust("1 day");
      const decodedValue2 = yield* instance("endpoint");
      yield* SubscriptionRef.set(current, decodedValue2);
      yield* TestClock.adjust("1 millis");
      const currentSilent = yield* health.silent;
      assert.isFalse(currentSilent);

      assert.equal((yield* send(web.handler, body)).status, 204);
      assert.deepEqual(hints, [repository]);
      yield* SubscriptionRef.update(current, (loaded) =>
        LoadedInstance.make({
          ...loaded,
          config: UsineConfig.make({
            ...loaded.config,
            webhooks: {
              mode: "endpoint",
              publicUrl: new URL("https://new.example/webhooks/github"),
            },
          }),
        }),
      );
      yield* TestClock.adjust("1 millis");
      assert.deepEqual(urls, [
        "https://usine.example/webhooks/github",
        "https://new.example/webhooks/github",
      ]);
      for (const mode of ["deliveries", "off"] as const) {
        const decodedValue1 = yield* instance(mode);
        yield* SubscriptionRef.set(current, decodedValue1);
        yield* TestClock.adjust("1 millis");

        assert.equal((yield* send(web.handler, body)).status, 404);
      }
      assert.deepEqual(hints, [repository]);
    }).pipe(
      Effect.provide(WebhookHealth.layer.pipe(Layer.provideMerge(TestClock.layer()))),
      Effect.provideService(ConfigProvider.ConfigProvider, configured),
      Effect.scoped,
    ),
  ));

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

/** The value of each plugin's secret, by `<plugin>/<secret>`. */
const secretValues: ReadonlyMap<string, string> = new Map([
  ["ticket/token", bearerToken],
  ["ticket/api_key", "ticket-api-key"],
  ["alert/key", "alert-token"],
]);

/** A plugin without a webhook. */
const quietPlugin = definePlugin({
  ...ticketPlugin,
  name: PluginName.make("quiet"),
  webhook: Option.none(),
});

it("hands a bearer delivery to its plugin and answers each refusal with its status", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const deliveries: Array<{ readonly plugin: string; readonly delivery: WebhookDelivery }> = [];
      const answer = yield* Ref.make<Effect.Effect<void, DeliveryRefused | SourceHandlerError>>(
        Effect.void,
      );
      const attached = yield* Ref.make<ReadonlySet<PluginName>>(new Set([ticketPlugin.name]));
      const secretSet = yield* Ref.make(true);
      const health = yield* WebhookHealth;
      const loaded = yield* instance("off");
      const routes = yield* webhookEndpoint({
        instances: { get: Effect.succeed(loaded), changes: Stream.never },
        registry: {
          get: (name) =>
            Option.fromUndefinedOr(
              [ticketPlugin, alertPlugin, quietPlugin].find((plugin) => plugin.name === name),
            ),
        },
        sources: {
          delivered: (plugin, delivery) =>
            Effect.sync(() => deliveries.push({ plugin, delivery })).pipe(
              Effect.andThen(answer.pipe(Ref.get, Effect.flatten)),
            ),
          attached: Ref.get(attached),
        },
        health,
        secret: (plugin, id) =>
          Effect.map(Ref.get(secretSet), (set) =>
            Option.map(
              Option.filter(Option.fromUndefinedOr(secretValues.get(`${plugin}/${id}`)), () => set),
              Redacted.make,
            ),
          ),
        app: Option.none(),
      });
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
          // Without an App, the github plugin takes no delivery.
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
      yield* Ref.set(secretSet, false);
      const unset = yield* answered();
      assert.equal(unset, 503);
    }).pipe(
      Effect.provide(WebhookHealth.layer.pipe(Layer.provideMerge(TestClock.layer()))),
      Effect.scoped,
    ),
  ));
