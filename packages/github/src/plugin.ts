import type { GitHubIdentityKind } from "@usine/core/github-identity";
import { RepositoryName } from "@usine/core/repository";
import { type Brand, Context, type DateTime, type Effect, type Option, Schema } from "effect";
import type { HttpClientRequest, HttpClientResponse } from "effect/http";
import { WebhookDeliveryId } from "./delivery.ts";
import type { GitHubError } from "./error.ts";
import type { GitHubItemWriter } from "./item-writer.ts";
import type { GitHubLabelWriter } from "./label-writer.ts";
import type { GitHubPolling } from "./polling/polling.ts";

/**
 * The error when a plugin names a repository that isn't in the instance's registry. No request
 * was sent to GitHub.
 */
export class RepositoryNotRegisteredError extends Schema.TaggedError<
  RepositoryNotRegisteredError,
  Brand.Brand<"@usine/github/plugin/RepositoryNotRegisteredError">
>("@usine/github/RepositoryNotRegisteredError")("RepositoryNotRegisteredError", {
  repository: RepositoryName,
  message: Schema.NonEmptyString,
}) {}

/**
 * Returns `Service` with every method that takes a repository first also failing with
 * `RepositoryNotRegisteredError`, for a repository outside the registry.
 */
export type RegisteredOnly<Service> = {
  readonly [Method in keyof Service]: Service[Method] extends (
    ...args: infer Parameters
  ) => Effect.Effect<infer Success, infer Failure, infer Services>
    ? (
        ...args: Parameters
      ) => Effect.Effect<Success, Failure | RepositoryNotRegisteredError, Services>
    : Service[Method];
};

/** A webhook delivery of the instance's GitHub App that names a registered repository. */
export class RepositoryDelivery extends Schema.Class<
  RepositoryDelivery,
  Brand.Brand<"@usine/github/plugin/RepositoryDelivery">
>("@usine/github/RepositoryDelivery")({
  id: WebhookDeliveryId,
  /** The GitHub webhook event name, such as `issues` or `push`. */
  event: Schema.NonEmptyString,
  /** The repository as the registry spells it. */
  repository: RepositoryName,
}) {}

/** The deliveries that one read returned. */
export interface DeliveryPage {
  /** The deliveries that name a registered repository, newest first. */
  readonly deliveries: ReadonlyArray<RepositoryDelivery>;
  /**
   * The greatest ID of every delivery that the read returned, including the pings and the
   * deliveries of other repositories that `deliveries` leaves out: the next read's `after`. `None`
   * when the read returned no delivery.
   */
  readonly newest: Option.Option<WebhookDeliveryId>;
}

/** What `PluginGitHub` offers when the instance's identity is its GitHub App. */
export interface PluginGitHubApp {
  /**
   * Reads the App's webhook deliveries with IDs greater than `after`; pass `None` for the first
   * read.
   */
  readonly deliveries: (
    after: Option.Option<WebhookDeliveryId>,
  ) => Effect.Effect<DeliveryPage, GitHubError>;
  /** Sets the App's webhook URL to `url`. */
  readonly configureWebhook: (url: URL) => Effect.Effect<void, GitHubError>;
}

/**
 * A GitHub client that sends requests as the instance's GitHub identity, which the server lends to
 * the plugins that list `github` in `uses`. It holds the token: no member returns it. Every
 * method that names a repository fails with `RepositoryNotRegisteredError`, and sends nothing,
 * for a repository outside the instance's registry. A `GitHubRateLimitError` of any request moves
 * the instance's backoff, which `awaitBackoff` waits for.
 */
export class PluginGitHub extends Context.Service<
  PluginGitHub,
  {
    /** Whether the instance acts on GitHub as its App or as a personal identity. */
    readonly kind: GitHubIdentityKind;
    readonly polling: RegisteredOnly<GitHubPolling["Service"]>;
    readonly items: RegisteredOnly<GitHubItemWriter["Service"]>;
    readonly labels: RegisteredOnly<GitHubLabelWriter["Service"]>;
    /** The App's deliveries and webhook, or `None` with a personal identity. */
    readonly app: Option.Option<PluginGitHubApp>;
    /**
     * Sends `request`, whose URL is a path relative to the repository's REST root,
     * `https://api.github.com/repos/<owner>/<name>/`, such as `issues/12/comments`. Fails with
     * `GitHubApiError`, without sending it, for an absolute URL or a path that leaves the root.
     * Returns every response, except a 403 or 429 with a retry time, which fails with
     * `GitHubRateLimitError`.
     */
    readonly rest: (
      repository: RepositoryName,
      request: HttpClientRequest.HttpClientRequest,
    ) => Effect.Effect<
      HttpClientResponse.HttpClientResponse,
      GitHubError | RepositoryNotRegisteredError
    >;
    /** Waits until the instance's GitHub backoff ends; returns at once without one. */
    readonly awaitBackoff: Effect.Effect<void>;
    /**
     * Moves the instance's GitHub backoff to `until` when it is later, for a deadline that an
     * answer carries without failing, such as the poll interval that GitHub asks for.
     */
    readonly defer: (until: Option.Option<DateTime.Utc>) => Effect.Effect<void>;
  }
>()("@usine/github/plugin/PluginGitHub") {}

/**
 * The facts of the `github` host service that a plugin's settings check reads: the kind of the
 * identity that the configuration being checked sets.
 */
export class GitHubFacts extends Context.Service<
  GitHubFacts,
  { readonly kind: GitHubIdentityKind }
>()("@usine/github/plugin/GitHubFacts") {}
