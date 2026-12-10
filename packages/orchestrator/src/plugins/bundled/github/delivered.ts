import type { LoadedInstance } from "@usine/config/instance";
import { canonicalRepositoryName, RepositoryName } from "@usine/core/repository";
import { DeliveryRefused, type WebhookDelivery } from "@usine/plugin/webhook";
import { Effect, Option, Schema } from "effect";
import type { WebhookHealth } from "./webhooks.ts";

const Payload = Schema.fromJsonString(
  Schema.Struct({
    repository: Schema.OptionFromOptionalKey(Schema.Struct({ full_name: RepositoryName })),
  }),
);

const decoder = new TextDecoder();

/** What the GitHub source's `delivered` handler reads and calls. */
export interface GitHubDeliveryDependencies {
  readonly instances: { readonly get: Effect.Effect<LoadedInstance> };
  readonly health: Pick<WebhookHealth["Service"], "received">;
  /** Records that a delivery named `repository`. */
  readonly signal: (repository: RepositoryName) => Effect.Effect<void>;
  /** Queues a re-read of `repository`. */
  readonly refresh: (repository: RepositoryName) => Effect.Effect<void>;
}

/**
 * Returns the GitHub source's `delivered` handler. It reads the event from `x-github-event` and
 * `repository.full_name` from the body, and queues a re-read of a registered repository; the
 * delivery's payload isn't kept. Fails with `DeliveryRefused` for a delivery without an event or
 * whose body isn't a GitHub payload.
 */
export const gitHubDelivered =
  ({ instances, health, signal, refresh }: GitHubDeliveryDependencies) =>
  (delivery: WebhookDelivery) =>
    Effect.gen(function* () {
      const event = yield* Schema.decodeUnknownEffect(Schema.NonEmptyString)(
        delivery.headers["x-github-event"],
      ).pipe(
        Effect.mapError(() => DeliveryRefused.make({ message: "Missing GitHub event header" })),
      );
      yield* Effect.annotateCurrentSpan({ event });
      const payload = yield* Schema.decodeEffect(Payload)(decoder.decode(delivery.body)).pipe(
        Effect.mapError(() => DeliveryRefused.make({ message: "Invalid webhook payload" })),
      );
      yield* health.received;
      if (event === "ping" || Option.isNone(payload.repository)) {
        return yield* Effect.logInfo("Webhook delivery needs no repository refresh", { event });
      }
      const repository = payload.repository.value.full_name;
      yield* Effect.annotateCurrentSpan({ repository });
      const instance = yield* instances.get;
      const registered = instance.config.repos.find(
        ({ name }) => canonicalRepositoryName(name) === canonicalRepositoryName(repository),
      );
      if (registered === undefined) {
        return yield* Effect.logInfo("Webhook delivery ignored for an unregistered repository", {
          repository,
          event,
        });
      }
      yield* signal(registered.name);
      yield* refresh(registered.name);
      yield* Effect.logInfo("Webhook delivery queued a re-read of the repository", {
        repository: registered.name,
        event,
      });
    }).pipe(Effect.withSpan("GitHubSource.delivered"));
