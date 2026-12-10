import type { LoadedInstance } from "@usine/config/instance";
import { CursorKey } from "@usine/core/cursor";
import { PluginCursors } from "@usine/plugin/host";
import { GitHubApp, WebhookDeliveryId } from "@usine/github/github-app";
import { Clock, Context, DateTime, Duration, Effect, Equal, Layer, Option, Stream } from "effect";
import type { WatchedInstance } from "../../../../reloads.ts";
import { PollingTriggers } from "./polling.ts";
import type { RepositoryName } from "@usine/core/repository";

const INTERVAL_MS = 10_000;

/** Tells the core that a delivery named `repository`: the intake's `signal`. */
type Signal = (repository: RepositoryName) => Effect.Effect<void>;

const make = Effect.gen(function* () {
  const app = yield* Effect.serviceOption(GitHubApp);
  const cursors = yield* PluginCursors;
  const polling = yield* PollingTriggers;

  /**
   * Reads the deliveries since the stored cursor, and calls `signal` for each registered
   * repository that one of them names before it asks the poll to read the repository.
   */
  const poll = Effect.fn("WebhookDeliveries.poll")(function* (
    instance: LoadedInstance,
    signal: Signal,
  ) {
    if (Option.isNone(app)) {
      yield* Effect.logDebug("Read no webhook deliveries: the instance has no GitHub App");
      return;
    }
    const installation = yield* app.value.installation;
    yield* Effect.annotateCurrentSpan({ installationId: installation.id });
    // `plugin:github:deliveries:<installation>` in the cursor store.
    const key = CursorKey.make(`deliveries:${installation.id}`);
    const after = yield* cursors.read(key, WebhookDeliveryId);
    const deliveries = yield* app.value.deliveries(after);
    if (deliveries.length === 0) {
      yield* Effect.logDebug("No new webhook deliveries", { installationId: installation.id });
      return;
    }
    const relevant = deliveries.filter(
      (delivery) => delivery.event !== "ping" && Option.isSome(delivery.repositoryId),
    );
    const access =
      relevant.length === 0
        ? []
        : yield* app.value.projectAccess(instance.config.repos.map(({ name }) => name));
    const registered = new Map(
      access.flatMap((project) =>
        project._tag === "CoveredProject"
          ? [[project.repositoryId, project.repository] as const]
          : [],
      ),
    );
    const repositories = new Set(
      relevant.flatMap((delivery) =>
        Option.toArray(
          Option.flatMap(delivery.repositoryId, (id) => Option.fromUndefinedOr(registered.get(id))),
        ),
      ),
    );
    for (const repository of repositories) {
      yield* signal(repository);
      yield* polling.hint(repository);
    }
    let newest = after;
    for (const delivery of deliveries) {
      if (Option.isNone(newest) || BigInt(delivery.id) > BigInt(newest.value)) {
        newest = Option.some(delivery.id);
      }
    }
    if (Option.isSome(newest)) yield* cursors.write(key, WebhookDeliveryId, newest.value);
    yield* Effect.logInfo("Webhook delivery hints processed", {
      installationId: installation.id,
      deliveries: deliveries.length,
      hintedRepositories: repositories.size,
      ignoredPingOrMissingRepository: deliveries.length - relevant.length,
      ignoredUnregistered: relevant.filter(
        (delivery) => !Option.exists(delivery.repositoryId, (id) => registered.has(id)),
      ).length,
    });
  });

  const source = (instances: WatchedInstance, startup: LoadedInstance, signal: Signal) =>
    Effect.gen(function* () {
      if (startup.config.webhooks.mode !== "deliveries") {
        yield* Effect.logInfo("Webhook delivery polling disabled", {
          mode: startup.config.webhooks.mode,
        });
        return yield* Effect.never;
      }
      if (Option.isNone(app)) {
        yield* Effect.logWarning(
          "Webhook delivery polling needs a GitHub App; normal polling remains active",
          { mode: startup.config.webhooks.mode },
        );
        return yield* Effect.never;
      }
      yield* Effect.logInfo("Webhook delivery polling started", { intervalMs: INTERVAL_MS });
      return yield* Effect.gen(function* () {
        const instance = yield* instances.get;
        const delay = yield* poll(instance, signal).pipe(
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

  const run = (instances: WatchedInstance, signal: Signal): Effect.Effect<never> =>
    instances.changes.pipe(
      Stream.changesWith((before, after) =>
        Equal.equals(before.config.webhooks, after.config.webhooks),
      ),
      Stream.switchMap((instance) =>
        Stream.fromEffect(
          source(instances, instance, signal).pipe(
            Effect.onInterrupt(() =>
              Effect.logInfo("Webhook hint source stopped", {
                mode: instance.config.webhooks.mode,
              }),
            ),
          ),
        ),
      ),
      Stream.runDrain,
      Effect.andThen(Effect.never),
    );

  return { poll, run };
});

export class WebhookDeliveries extends Context.Service<
  WebhookDeliveries,
  Effect.Success<typeof make>
>()("@usine/orchestrator/plugins/bundled/github/polling/deliveries/WebhookDeliveries") {
  static readonly layer = Layer.effect(WebhookDeliveries, make);
}
