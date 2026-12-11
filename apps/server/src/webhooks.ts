import { PluginName } from "@usine/core/plugin";
import type { CurrentInstance } from "@usine/orchestrator/current-instance";
import type { PluginRegistry } from "@usine/orchestrator/plugins/registry";
import type { TriggerSources } from "@usine/orchestrator/plugins/supervisor";
import {
  carriesSignature,
  deliveryHeaders,
  verifySignature,
} from "@usine/orchestrator/plugins/webhook";
import type { SecretId } from "@usine/plugin/host";
import {
  type Brand,
  ByteSize,
  Config,
  DateTime,
  Effect,
  Layer,
  Option,
  type Redacted,
  Schema,
} from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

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
  /** The current configuration, whose plugin entries map each webhook's secret. */
  readonly instances: Pick<CurrentInstance["Service"], "get">;
  readonly registry: Pick<PluginRegistry["Service"], "get">;
  readonly sources: Pick<TriggerSources["Service"], "delivered" | "attached">;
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
 * Returns the value of `plugin`'s secret `id`: the variable that the plugin's entry under
 * `plugins` maps it to, read from the environment over the instance's `.env`. `None` when the
 * entry maps no variable or the variable isn't set.
 */
const pluginSecret = Effect.fn("Server.pluginWebhookSecret")(function* (
  services: WebhookServices,
  plugin: PluginName,
  id: SecretId,
) {
  const { config } = yield* services.instances.get;
  const entry = new Map(Object.entries(config.plugins)).get(plugin);
  const variable = Option.flatMap(Option.fromUndefinedOr(entry), ({ secrets }) =>
    Option.fromUndefinedOr(new Map(Object.entries(secrets)).get(id)),
  );
  if (Option.isNone(variable)) return Option.none<Redacted.Redacted>();
  return yield* Config.option(Config.schema(Secret, variable.value)).pipe(
    Effect.catch((error) =>
      Effect.logWarning("Could not read a plugin's webhook secret", {
        plugin,
        secret: id,
        variable: variable.value,
        message: error.message,
      }).pipe(Effect.as(Option.none<Redacted.Redacted>())),
    ),
  );
});

/**
 * Serves `POST /webhooks/<plugin>` for each plugin that declares a webhook, verified with the
 * secret that the plugin's entry maps; the secret is read for each delivery, so a reload applies
 * a new mapping.
 */
export const webhookEndpoint = (
  services: WebhookServices,
): Layer.Layer<never, never, HttpRouter.HttpRouter> => {
  const route = Effect.gen(function* () {
    const { plugin } = yield* HttpRouter.params;
    const name = Schema.decodeUnknownOption(PluginName)(plugin);
    if (Option.isNone(name)) return HttpServerResponse.empty({ status: 404 });
    return yield* answered(
      name.value,
      receive(
        services,
        name.value,
        Effect.suspend(() =>
          Option.match(
            Option.flatMap(services.registry.get(name.value), ({ webhook }) => webhook),
            {
              onNone: () => Effect.succeedNone,
              onSome: ({ signature }) => pluginSecret(services, name.value, signature.secret),
            },
          ),
        ),
      ),
    );
  });
  return HttpRouter.add("POST", "/webhooks/:plugin", route);
};
