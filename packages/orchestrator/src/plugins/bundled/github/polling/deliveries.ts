import { CursorKey } from "@usine/core/cursor";
import { canonicalRepositoryName, type RepositoryName } from "@usine/core/repository";
import { WebhookDeliveryId } from "@usine/github/github-app";
import { PluginGitHub, type PluginGitHubApp } from "@usine/github/plugin";
import { PluginCursors, PluginSettings } from "@usine/plugin/host";
import { Clock, Context, DateTime, Duration, Effect, Layer, Option } from "effect";
import type { GitHubSettings } from "../settings.ts";
import { PollingTriggers } from "./polling.ts";

/** The wait between two reads of the App's deliveries. */
const INTERVAL_MS = 10_000;

/** The key of the newest delivery read, `plugin:github:deliveries` in the cursor store. */
const DELIVERIES_KEY = CursorKey.make("deliveries");

type Signal = (repository: RepositoryName) => Effect.Effect<void>;

/** Reads the App's webhook deliveries as hints, with `webhooks: deliveries`. */
const make = Effect.gen(function* () {
  const github = yield* PluginGitHub;
  const cursors = yield* PluginCursors;
  const polling = yield* PollingTriggers;
  const { webhooks } = yield* PluginSettings<GitHubSettings>();

  /**
   * Reads the deliveries after the stored one, and asks for a refresh of each registered
   * repository that one of them names.
   */
  const poll = Effect.fn("WebhookDeliveries.poll")(function* (
    app: PluginGitHubApp,
    signal: Signal,
  ) {
    const after = yield* cursors.read(DELIVERIES_KEY, WebhookDeliveryId);
    const page = yield* app.deliveries(after);
    if (Option.isNone(page.newest)) {
      yield* Effect.logDebug("No new webhook deliveries");
      return;
    }
    const repositories = new Map(
      page.deliveries.map(
        ({ repository }) => [canonicalRepositoryName(repository), repository] as const,
      ),
    );
    for (const repository of repositories.values()) {
      yield* signal(repository);
      yield* polling.hint(repository);
    }
    yield* cursors.write(DELIVERIES_KEY, WebhookDeliveryId, page.newest.value);
    yield* Effect.logInfo("Webhook delivery hints processed", {
      deliveries: page.deliveries.length,
      hintedRepositories: repositories.size,
    });
  });

  // `run` never returns, so wrapping it in Effect.fn would open a span that never closes; `poll`
  // opens the span for each read.
  const run = (signal: Signal): Effect.Effect<never> =>
    Effect.gen(function* () {
      if (webhooks !== "deliveries") {
        yield* Effect.logInfo("Webhook delivery polling disabled", { mode: webhooks });
        return yield* Effect.never;
      }
      if (Option.isNone(github.app)) {
        yield* Effect.logWarning(
          "Webhook delivery polling needs a GitHub App; normal polling remains active",
          { mode: webhooks },
        );
        return yield* Effect.never;
      }
      const app = github.app.value;
      yield* Effect.logInfo("Webhook delivery polling started", { intervalMs: INTERVAL_MS });
      return yield* Effect.gen(function* () {
        const delay = yield* poll(app, signal).pipe(
          Effect.timeout("30 seconds"),
          Effect.as(INTERVAL_MS),
          Effect.catch((error) =>
            Effect.gen(function* () {
              const sleepMs =
                error._tag === "GitHubRateLimitError"
                  ? Math.max(
                      INTERVAL_MS,
                      DateTime.toEpochMillis(error.retryAt) - (yield* Clock.currentTimeMillis),
                    )
                  : INTERVAL_MS;
              yield* Effect.logWarning("Webhook delivery polling failed; polling remains active", {
                errorTag: error._tag,
                message: error.message,
                sleepMs,
              });
              return sleepMs;
            }),
          ),
        );
        yield* Effect.sleep(Duration.millis(delay));
      }).pipe(Effect.forever);
    });

  return { poll, run };
});

/** Reads the App's webhook deliveries and turns them into repository hints. */
export class WebhookDeliveries extends Context.Service<
  WebhookDeliveries,
  Effect.Success<typeof make>
>()("@usine/orchestrator/plugins/bundled/github/polling/deliveries/WebhookDeliveries") {
  static readonly layer = Layer.effect(WebhookDeliveries, make);
}
