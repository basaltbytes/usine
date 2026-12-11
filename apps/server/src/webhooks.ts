import type { LoadedInstance } from "@usine/config/instance";
import { PluginName } from "@usine/core/plugin";
import type { GitHubApp } from "@usine/github/github-app";
import type { CurrentInstance } from "@usine/orchestrator/current-instance";
import { gitHubPluginName } from "@usine/github/items";
import type { PluginRegistry } from "@usine/orchestrator/plugins/registry";
import type { TriggerSources } from "@usine/orchestrator/plugins/supervisor";
import {
  carriesSignature,
  deliveryHeaders,
  verifySignature,
} from "@usine/orchestrator/plugins/webhook";
import type { WebhookHealth } from "@usine/orchestrator/webhooks";
import type { SecretId } from "@usine/plugin/host";
import {
  type Brand,
  ByteSize,
  Config,
  DateTime,
  Effect,
  Equal,
  Layer,
  Option,
  type Redacted,
  Ref,
  Schema,
  Stream,
  type Scope,
} from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

export class WebhookConfigurationError extends Schema.TaggedError<
  WebhookConfigurationError,
  Brand.Brand<"@usine/server/webhooks/WebhookConfigurationError">
>("@usine/server/WebhookConfigurationError")("WebhookConfigurationError", {
  message: Schema.String,
}) {}

class WebhookRequestError extends Schema.TaggedError<
  WebhookRequestError,
  Brand.Brand<"@usine/server/webhooks/WebhookRequestError">
>("@usine/server/WebhookRequestError")("WebhookRequestError", {
  status: Schema.Literals([400, 401, 404, 503]),
  message: Schema.String,
}) {}

const Secret = Schema.Redacted(Schema.NonEmptyString);

type WebhookHandler = Effect.Effect<
  HttpServerResponse.HttpServerResponse,
  never,
  HttpServerRequest.HttpServerRequest
>;

/** What the webhook routes read from the runtime. */
export interface WebhookServices {
  readonly instances: Pick<CurrentInstance["Service"], "get" | "changes">;
  readonly registry: Pick<PluginRegistry["Service"], "get">;
  readonly sources: Pick<TriggerSources["Service"], "delivered" | "attached">;
  /** The health of the `github` plugin's endpoint, which each delivery it takes keeps alive. */
  readonly health: Pick<WebhookHealth["Service"], "reset" | "received">;
  /** The value of a plugin's secret, or `None` when it isn't set. */
  readonly secret: (
    plugin: PluginName,
    id: SecretId,
  ) => Effect.Effect<Option.Option<Redacted.Redacted>>;
  /** The GitHub App, which receives the `github` plugin's deliveries; `None` for a personal identity. */
  readonly app: Option.Option<Pick<GitHubApp["Service"], "configureWebhook">>;
}

const refused = (status: WebhookRequestError["status"], message: string) =>
  WebhookRequestError.make({ status, message });

/**
 * Reads a delivery to `name`'s webhook within its declared size and ten seconds, verifies its
 * signature over the raw bytes with `secret`, and hands it to the plugin's source within two
 * seconds.
 */
const receive = Effect.fn("Server.pluginWebhook")(function* (
  services: WebhookServices,
  name: PluginName,
  secret: Effect.Effect<Option.Option<Redacted.Redacted>>,
) {
  yield* Effect.annotateCurrentSpan({ plugin: name });
  const plugin = services.registry.get(name);
  if (Option.isNone(plugin)) return yield* refused(404, "Unknown plugin");
  if (Option.isNone(plugin.value.webhook)) {
    return yield* refused(404, "The plugin has no webhook");
  }
  const declaration = plugin.value.webhook.value;
  const key = yield* secret;
  if (Option.isNone(key)) return yield* refused(503, "The plugin's webhook secret isn't set");
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (!carriesSignature(declaration, request.headers)) {
    return yield* refused(401, "Invalid webhook signature");
  }
  const bytes = yield* request.arrayBuffer.pipe(
    Effect.provideService(
      HttpServerRequest.MaxBodySize,
      ByteSize.fromInputUnsafe(declaration.maxBody),
    ),
    Effect.timeout("10 seconds"),
    Effect.mapError(() =>
      refused(400, "Could not read webhook body within its size or time limit"),
    ),
  );
  const body = new Uint8Array(bytes);
  if (!(yield* verifySignature(declaration, request.headers, body, key.value))) {
    return yield* refused(401, "Invalid webhook signature");
  }
  yield* services.sources
    .delivered(name, {
      headers: deliveryHeaders(declaration, request.headers),
      body,
      receivedAt: yield* DateTime.now,
    })
    .pipe(
      Effect.catchTags({
        DeliveryRefused: (error) => Effect.fail(refused(400, error.message)),
        SourceHandlerError: (error) =>
          Effect.gen(function* () {
            const running = (yield* services.sources.attached).has(name);
            if (error.reason === "unavailable" && running) {
              return yield* refused(404, "The plugin takes no webhook delivery");
            }
            return yield* refused(503, "The plugin couldn't take the delivery; try again later");
          }),
      }),
    );
  yield* Effect.logInfo("Webhook delivery handed to its plugin", { plugin: name });
  return HttpServerResponse.empty({ status: 204 });
});

/**
 * Answers a refusal of a request to `plugin`'s webhook with its status, and never caches the
 * answer.
 */
const answered = (
  plugin: PluginName,
  handler: Effect.Effect<
    HttpServerResponse.HttpServerResponse,
    WebhookRequestError,
    HttpServerRequest.HttpServerRequest
  >,
): WebhookHandler =>
  handler.pipe(
    Effect.catchTag("WebhookRequestError", (error) =>
      Effect.logWarning("Webhook delivery rejected", {
        plugin,
        status: error.status,
        reason: error.message,
      }).pipe(Effect.as(HttpServerResponse.text(error.message, { status: error.status }))),
    ),
    Effect.map(HttpServerResponse.setHeaders({ "cache-control": "no-store" })),
  );

/**
 * Returns the handler of the `github` plugin's webhook for the current configuration: 404 unless
 * `webhooks.mode` is `endpoint`, with the secret of `USINE_GITHUB_WEBHOOK_SECRET`, after it set
 * the App's webhook URL.
 */
const makeGitHubHandler: (
  services: WebhookServices,
  app: Pick<GitHubApp["Service"], "configureWebhook">,
) => Effect.Effect<WebhookHandler, WebhookConfigurationError> = Effect.fn("Server.webhookHandler")(
  function* (services: WebhookServices, app: Pick<GitHubApp["Service"], "configureWebhook">) {
    const instances: { readonly get: Effect.Effect<LoadedInstance> } = services.instances;
    const {
      config: { webhooks },
    } = yield* instances.get;
    yield* Effect.annotateCurrentSpan({ mode: webhooks.mode });
    if (webhooks.mode !== "endpoint") {
      yield* Effect.logInfo("Webhook endpoint disabled", { mode: webhooks.mode });
      // The caller runs the prepared webhook response action.
      // @effect-diagnostics-next-line returnEffectInGen:off
      return Effect.succeed(HttpServerResponse.empty({ status: 404 }));
    }
    const secret = yield* Config.schema(Secret, "USINE_GITHUB_WEBHOOK_SECRET").pipe(
      Effect.mapError(() =>
        WebhookConfigurationError.make({
          message:
            "Endpoint mode requires USINE_GITHUB_WEBHOOK_SECRET in the instance .env or environment. Set it to the GitHub App webhook secret and restart usine up.",
        }),
      ),
    );
    yield* app.configureWebhook(webhooks.publicUrl).pipe(
      Effect.timeout("30 seconds"),
      Effect.tapError((error) =>
        Effect.logWarning(
          "Could not configure the App webhook URL; normal polling remains active",
          {
            errorTag: error._tag,
            message: error.message,
          },
        ),
      ),
      Effect.ignore,
    );
    const github = Effect.gen(function* () {
      if ((yield* instances.get).config.webhooks.mode !== "endpoint") {
        return HttpServerResponse.empty({ status: 404 });
      }
      const response = yield* receive(services, gitHubPluginName, Effect.succeedSome(secret));
      yield* services.health.received;
      return response;
    });
    // The caller runs the prepared webhook response action.
    // @effect-diagnostics-next-line returnEffectInGen:off
    return answered(gitHubPluginName, github);
  },
);

/**
 * Serves `POST /webhooks/<plugin>` for each plugin that declares a webhook. The `github` plugin's
 * route follows `webhooks.mode` and sets the App's webhook URL, and is replaced when the accepted
 * webhook configuration changes; without an App it answers 404.
 */
export const webhookEndpoint: (
  services: WebhookServices,
) => Effect.Effect<
  Layer.Layer<never, never, HttpRouter.HttpRouter>,
  WebhookConfigurationError,
  Scope.Scope
> = Effect.fn("Server.webhookEndpoint")(function* (services: WebhookServices) {
  const { instances, health } = services;
  const disabled: WebhookHandler = Effect.succeed(HttpServerResponse.empty({ status: 404 }));
  const active = yield* Ref.make(disabled);
  if (Option.isSome(services.app)) {
    const app = services.app.value;
    const initial = yield* instances.get;
    const handler = yield* makeGitHubHandler(services, app);
    yield* Ref.set(active, handler);
    yield* instances.changes.pipe(
      Stream.map(({ config }) => config.webhooks),
      Stream.changesWith((before, after) => Equal.equals(before, after)),
      Stream.dropWhile((webhooks) => Equal.equals(webhooks, initial.config.webhooks)),
      Stream.switchMap((webhooks) =>
        Stream.fromEffect(
          Effect.gen(function* () {
            yield* Ref.set(active, Effect.succeed(HttpServerResponse.empty({ status: 503 })));
            yield* health.reset;
            const handler = yield* makeGitHubHandler(services, app).pipe(
              Effect.catchTag("WebhookConfigurationError", (error) =>
                Effect.logWarning("Webhook endpoint unavailable; normal polling remains active", {
                  mode: webhooks.mode,
                  message: error.message,
                }).pipe(Effect.as(Effect.succeed(HttpServerResponse.empty({ status: 503 })))),
              ),
            );
            yield* Ref.set(active, handler);
            yield* Effect.logInfo("Webhook endpoint configuration applied", {
              mode: webhooks.mode,
            });
          }),
        ),
      ),
      Stream.runDrain,
      Effect.forkScoped,
    );
  }
  const route = Effect.gen(function* () {
    const { plugin } = yield* HttpRouter.params;
    const name = Schema.decodeUnknownOption(PluginName)(plugin);
    if (Option.isNone(name)) return HttpServerResponse.empty({ status: 404 });
    if (name.value === gitHubPluginName) return yield* active.pipe(Ref.get, Effect.flatten);
    return yield* answered(
      name.value,
      receive(
        services,
        name.value,
        Effect.suspend(() => {
          const declared = services.registry.get(name.value);
          return Option.match(
            Option.flatMap(declared, ({ webhook }) => webhook),
            {
              onNone: () => Effect.succeedNone,
              onSome: ({ signature }) => services.secret(name.value, signature.secret),
            },
          );
        }),
      ),
    );
  });
  return HttpRouter.add("POST", "/webhooks/:plugin", route);
});
