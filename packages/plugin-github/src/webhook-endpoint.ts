import { PluginSettings, SourceFailureReport } from "@usine/plugin/host";
import { PluginGitHub } from "@usine/github/plugin";
import { Clock, Context, Duration, Effect, Layer, Option, Ref } from "effect";
import { webhookSilent } from "./messages.ts";
import type { GitHubSettings } from "./settings.ts";

/** How long the endpoint waits for its first verified delivery before it reports silence. */
const SILENCE = Duration.minutes(10);

/** How long setting the App's webhook URL may take. */
const CONFIGURE_TIMEOUT = Duration.seconds(30);

const inactive: WebhookEndpoint["Service"] = {
  active: false,
  received: Effect.void,
  reports: Effect.succeed([]),
};

/**
 * The `github` plugin's webhook endpoint, with `webhooks.mode: endpoint`: when its layer is built,
 * it sets the App's webhook URL to the public URL of its settings, and it reports the endpoint as
 * silent until the first verified delivery arrives, once ten minutes have passed.
 */
export class WebhookEndpoint extends Context.Service<
  WebhookEndpoint,
  {
    /** Whether the endpoint takes deliveries: `webhooks.mode` is `endpoint`. */
    readonly active: boolean;
    /** Records a verified delivery, which ends the silence. */
    readonly received: Effect.Effect<void>;
    /** The failure report of a silent endpoint, empty while the endpoint isn't silent. */
    readonly reports: Effect.Effect<ReadonlyArray<SourceFailureReport>>;
  }
>()("@usine/plugin-github/webhook-endpoint/WebhookEndpoint") {
  static readonly layer = Layer.effect(
    WebhookEndpoint,
    Effect.gen(function* () {
      const { webhooks } = yield* PluginSettings<GitHubSettings>();
      const github = yield* PluginGitHub;
      if (webhooks.mode !== "endpoint") return inactive;
      const { publicUrl } = webhooks;
      if (Option.isSome(github.app)) {
        yield* github.app.value.configureWebhook(publicUrl).pipe(
          Effect.timeout(CONFIGURE_TIMEOUT),
          Effect.tap(() =>
            Effect.logInfo("Set the App's webhook URL", { publicUrl: publicUrl.href }),
          ),
          Effect.tapError((error) =>
            Effect.logWarning(
              "Could not set the App's webhook URL; normal polling remains active",
              { message: error.message },
            ),
          ),
          Effect.ignore,
          Effect.forkScoped,
        );
      } else {
        yield* Effect.logWarning(
          "The webhook endpoint needs a GitHub App; normal polling remains active",
          { publicUrl: publicUrl.href },
        );
      }
      const startedAt = yield* Clock.currentTimeMillis;
      const heard = yield* Ref.make(false);
      // The silence is logged once, when it starts, and not at each poll cycle that reports it.
      const logged = yield* Ref.make(false);
      const report = SourceFailureReport.make({
        key: "webhook:silent",
        code: webhookSilent.code,
        data: { publicUrl: publicUrl.href },
        severity: "warning",
        repository: Option.none(),
        loop: Option.none(),
        repairs: [],
        cause: Option.none(),
      });
      return {
        active: true,
        // The next poll cycle's reports leave the silence out.
        received: Effect.gen(function* () {
          if (yield* Ref.getAndSet(heard, true)) return;
          yield* Effect.logInfo("Received the first verified webhook delivery since the start");
        }),
        reports: Effect.gen(function* () {
          if (yield* Ref.get(heard)) return [];
          const now = yield* Clock.currentTimeMillis;
          if (now - startedAt < Duration.toMillis(SILENCE)) return [];
          if (!(yield* Ref.getAndSet(logged, true))) {
            yield* Effect.logWarning("The webhook endpoint has received no verified delivery", {
              publicUrl: publicUrl.href,
            });
          }
          return [report];
        }),
      };
    }),
  );

  /** An endpoint that takes no deliveries, as with `webhooks.mode` `off` or `deliveries`. */
  static readonly inactive = Layer.succeed(WebhookEndpoint, inactive);
}
