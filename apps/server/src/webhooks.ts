// This synchronous Node crypto boundary requires native key and cipher operations.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { createHmac, timingSafeEqual } from "node:crypto";
import { RepositoryName, canonicalRepositoryName } from "@usine/core/repository";
import type { GitHubApp } from "@usine/github/github-app";
import type { CurrentInstance } from "@usine/orchestrator/current-instance";
import type { LoadedInstance } from "@usine/config/instance";
import { gitHubPluginName } from "@usine/orchestrator/plugins/bundled";
import type { TriggerSources } from "@usine/orchestrator/plugins/supervisor";
import { RefreshHint } from "@usine/plugin/source";
import type { WebhookHealth } from "@usine/orchestrator/webhooks";
import {
  type Brand,
  ByteSize,
  Config,
  Effect,
  Equal,
  Layer,
  Option,
  Redacted,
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
  status: Schema.Literals([400, 401]),
  message: Schema.String,
}) {}

const Payload = Schema.fromJsonString(
  Schema.Struct({
    repository: Schema.OptionFromOptionalKey(Schema.Struct({ full_name: RepositoryName })),
  }),
);
const Secret = Schema.Redacted(Schema.NonEmptyString);
const MAX_BODY_BYTES = 25 * 1024 * 1024;

type WebhookHandler = Effect.Effect<
  HttpServerResponse.HttpServerResponse,
  never,
  HttpServerRequest.HttpServerRequest
>;

const makeWebhookHandler: (
  instances: { readonly get: Effect.Effect<LoadedInstance> },
  sources: Pick<TriggerSources["Service"], "refresh" | "signal">,
  health: WebhookHealth["Service"],
  app: Pick<GitHubApp["Service"], "configureWebhook">,
) => Effect.Effect<WebhookHandler, WebhookConfigurationError> = Effect.fn("Server.webhookHandler")(
  function* (
    instances: { readonly get: Effect.Effect<LoadedInstance> },
    sources: Pick<TriggerSources["Service"], "refresh" | "signal">,
    health: WebhookHealth["Service"],
    app: Pick<GitHubApp["Service"], "configureWebhook">,
  ) {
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

    const receive = Effect.fn("Server.githubWebhook")(function* () {
      if ((yield* instances.get).config.webhooks.mode !== "endpoint") {
        return HttpServerResponse.empty({ status: 404 });
      }
      const request = yield* HttpServerRequest.HttpServerRequest;
      const signature = request.headers["x-hub-signature-256"];
      if (signature === undefined || !/^sha256=[a-f0-9]{64}$/u.test(signature)) {
        return yield* WebhookRequestError.make({
          status: 401,
          message: "Invalid webhook signature",
        });
      }
      const bytes = yield* request.arrayBuffer.pipe(
        Effect.provideService(
          HttpServerRequest.MaxBodySize,
          ByteSize.fromInputUnsafe(MAX_BODY_BYTES),
        ),
        Effect.timeout("10 seconds"),
        Effect.mapError(() =>
          WebhookRequestError.make({
            status: 400,
            message: "Could not read webhook body within its size or time limit",
          }),
        ),
      );
      const body = Buffer.from(bytes);
      const expected = createHmac("sha256", Redacted.value(secret)).update(body).digest();
      if (!timingSafeEqual(expected, Buffer.from(signature.slice(7), "hex"))) {
        return yield* WebhookRequestError.make({
          status: 401,
          message: "Invalid webhook signature",
        });
      }
      const event = yield* Schema.decodeUnknownEffect(Schema.NonEmptyString)(
        request.headers["x-github-event"],
      ).pipe(
        Effect.mapError(() =>
          WebhookRequestError.make({ status: 400, message: "Missing GitHub event header" }),
        ),
      );
      yield* Effect.annotateCurrentSpan({ event });
      const payload = yield* Schema.decodeEffect(Payload)(body.toString("utf8")).pipe(
        Effect.mapError(() =>
          WebhookRequestError.make({ status: 400, message: "Invalid webhook payload" }),
        ),
      );
      yield* health.received;
      if (event === "ping" || Option.isNone(payload.repository)) {
        yield* Effect.logInfo("Webhook delivery needs no repository refresh", { event });
        return HttpServerResponse.empty({ status: 204 });
      }
      const repository = payload.repository.value.full_name;
      yield* Effect.annotateCurrentSpan({ repository, event });
      const instance = yield* instances.get;
      const registered = instance.config.repos.find(
        ({ name }) => canonicalRepositoryName(name) === canonicalRepositoryName(repository),
      );
      if (registered === undefined) {
        yield* Effect.logInfo("Webhook delivery ignored for an unregistered repository", {
          repository,
          event,
        });
      } else {
        yield* sources.signal(gitHubPluginName, registered.name);
        yield* sources
          .refresh(gitHubPluginName, RefreshHint.Repository({ repository: registered.name }))
          .pipe(
            Effect.matchEffect({
              onSuccess: () =>
                Effect.logInfo(
                  "Webhook delivery asked the GitHub source to re-read the repository",
                  {
                    repository: registered.name,
                    event,
                  },
                ),
              onFailure: (error) =>
                Effect.logWarning("Webhook delivery couldn't ask for a re-read; polling reads it", {
                  repository: registered.name,
                  event,
                  reason: error.reason,
                  message: error.message,
                }),
            }),
          );
      }
      return HttpServerResponse.empty({ status: 204 });
    });

    // The caller runs the prepared webhook response action.
    // @effect-diagnostics-next-line returnEffectInGen:off
    return receive().pipe(
      Effect.catchTag("WebhookRequestError", (error) =>
        Effect.logWarning("Webhook delivery rejected", {
          status: error.status,
          reason: error.message,
        }).pipe(Effect.as(HttpServerResponse.text(error.message, { status: error.status }))),
      ),
      Effect.map(
        HttpServerResponse.setHeaders({
          "cache-control": "no-store",
        }),
      ),
    );
  },
);

/** Replaces the endpoint handler and App URL when the accepted webhook configuration changes. */
export const webhookEndpoint: (
  instances: Pick<CurrentInstance["Service"], "get" | "changes">,
  sources: Pick<TriggerSources["Service"], "refresh" | "signal">,
  health: WebhookHealth["Service"],
  app: Pick<GitHubApp["Service"], "configureWebhook">,
) => Effect.Effect<
  Layer.Layer<never, never, HttpRouter.HttpRouter>,
  WebhookConfigurationError,
  Scope.Scope
> = Effect.fn("Server.webhookEndpoint")(function* (
  instances: Pick<CurrentInstance["Service"], "get" | "changes">,
  sources: Pick<TriggerSources["Service"], "refresh" | "signal">,
  health: WebhookHealth["Service"],
  app: Pick<GitHubApp["Service"], "configureWebhook">,
) {
  const initial = yield* instances.get;
  const webhookHandler = yield* makeWebhookHandler(instances, sources, health, app);
  const active = yield* Ref.make(webhookHandler);
  yield* instances.changes.pipe(
    Stream.map(({ config }) => config.webhooks),
    Stream.changesWith((before, after) => Equal.equals(before, after)),
    Stream.dropWhile((webhooks) => Equal.equals(webhooks, initial.config.webhooks)),
    Stream.switchMap((webhooks) =>
      Stream.fromEffect(
        Effect.gen(function* () {
          yield* Ref.set(active, Effect.succeed(HttpServerResponse.empty({ status: 503 })));
          yield* health.reset;
          const handler = yield* makeWebhookHandler(instances, sources, health, app).pipe(
            Effect.catchTag("WebhookConfigurationError", (error) =>
              Effect.logWarning("Webhook endpoint unavailable; normal polling remains active", {
                mode: webhooks.mode,
                message: error.message,
              }).pipe(Effect.as(Effect.succeed(HttpServerResponse.empty({ status: 503 })))),
            ),
          );
          yield* Ref.set(active, handler);
          yield* Effect.logInfo("Webhook endpoint configuration applied", { mode: webhooks.mode });
        }),
      ),
    ),
    Stream.runDrain,
    Effect.forkScoped,
  );
  return HttpRouter.add("POST", "/webhooks/github", Ref.get(active).pipe(Effect.flatten));
});
