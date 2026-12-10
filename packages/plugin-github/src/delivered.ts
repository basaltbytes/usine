import { canonicalRepositoryName, RepositoryName } from "@usine/core/repository";
import { DeliveryRefused, type WebhookDelivery } from "@usine/plugin/webhook";
import { Effect, Option, Schema } from "effect";

/** The parts of a GitHub webhook payload that the source reads. */
const Payload = Schema.fromJsonString(
  Schema.Struct({
    repository: Schema.OptionFromOptionalKey(Schema.Struct({ full_name: RepositoryName })),
  }),
);

const decoder = new TextDecoder();

/** What `gitHubDelivered` reads and calls. */
export interface GitHubDeliveryDependencies {
  /** The registered repositories, as the source last read its subscriptions. */
  readonly registered: Effect.Effect<ReadonlyArray<RepositoryName>>;
  readonly signal: (repository: RepositoryName) => Effect.Effect<void>;
  readonly refresh: (repository: RepositoryName) => Effect.Effect<void>;
}

/**
 * Returns the GitHub source's `delivered` handler: it reads the event and the repository of a
 * verified delivery, and queues a re-read of a registered repository. Refuses a delivery without
 * an event header or a JSON body.
 */
export const gitHubDelivered =
  ({ registered, signal, refresh }: GitHubDeliveryDependencies) =>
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
      if (event === "ping" || Option.isNone(payload.repository)) {
        return yield* Effect.logInfo("Webhook delivery needs no repository refresh", { event });
      }
      const repository = payload.repository.value.full_name;
      yield* Effect.annotateCurrentSpan({ repository });
      const known = (yield* registered).find(
        (name) => canonicalRepositoryName(name) === canonicalRepositoryName(repository),
      );
      if (known === undefined) {
        return yield* Effect.logInfo("Webhook delivery ignored for an unregistered repository", {
          repository,
          event,
        });
      }
      yield* signal(known);
      yield* refresh(known);
      yield* Effect.logInfo("Webhook delivery queued a re-read of the repository", {
        repository: known,
        event,
      });
    }).pipe(Effect.withSpan("GitHubSource.delivered"));
