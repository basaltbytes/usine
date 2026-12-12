import {
  canonicalRepositoryName,
  type RepositoryName,
  splitRepositoryName,
} from "@usine/core/repository";
import { GitHubApiError, GitHubApp, type WebhookDeliveryId } from "@usine/github/github-app";
import { GitHubIdentity, GitHubTokenUnavailableError } from "@usine/github/identity";
import { GitHubItemWriter } from "@usine/github/item-writer";
import { GitHubLabelWriter } from "@usine/github/label-writer";
import {
  type DeliveryPage,
  GitHubFacts,
  PluginGitHub,
  RepositoryDelivery,
  RepositoryNotRegisteredError,
} from "@usine/github/plugin";
import { GitHubPolling } from "@usine/github/polling";
import { GitHubRest } from "@usine/github/rest";
import { Effect, Exit, Layer, Option, Result, Schema } from "effect";
import { HttpClientRequest } from "effect/http";
import type { UsineConfig } from "@usine/config/factory";
import { CurrentInstance } from "../current-instance/current-instance.ts";
import { failureGotToken, failureStatus, isAccessRefusal } from "@usine/github/failure";
import { GitHubAccess } from "../github-access/github-access.ts";
import {
  type HostServiceEntry,
  HostServices,
  hostService,
  unlentHostService,
} from "../plugins/host/services.ts";
import { GitHubBackoff } from "./backoff.ts";
import { GitHubTokenRecord } from "./token.ts";

const isTokenUnavailable = Schema.is(GitHubTokenUnavailableError);
const isNotRegistered = Schema.is(RepositoryNotRegisteredError);

/** Percent-encoded slashes and backslashes, which GitHub could read as a separator. */
const ENCODED_SEPARATOR = /%2f|%5c/iu;

/** Returns the REST root of `repository`, `https://api.github.com/repos/<owner>/<name>/`. */
const restRoot = (repository: RepositoryName): URL => {
  const { owner, name } = splitRepositoryName(repository);
  return new URL(
    `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/`,
  );
};

/**
 * Returns the URL of `path` under the REST root of `repository`, or why it isn't one: an absolute
 * URL, a path from the host's root, a backslash or an encoded separator, or a path whose dot
 * segments leave the root.
 */
export const repositoryRestUrl = (
  repository: RepositoryName,
  path: string,
): Result.Result<string, string> => {
  if (URL.canParse(path)) return Result.fail("it is an absolute URL");
  if (path.startsWith("/")) return Result.fail("it starts at the host's root");
  if (path.includes("\\") || ENCODED_SEPARATOR.test(path)) {
    return Result.fail("it holds a backslash or an encoded separator");
  }
  const root = restRoot(repository);
  const resolved = new URL(path, root);
  return resolved.origin === root.origin && resolved.pathname.startsWith(root.pathname)
    ? Result.succeed(resolved.href)
    : Result.fail(`it leaves ${root.href}`);
};

/** Whether `exit` shows that a request got a token: it succeeded, or GitHub answered it. */
const gotToken = <A, E extends { readonly _tag: string }>(exit: Exit.Exit<A, E>): boolean =>
  Exit.isSuccess(exit) ||
  Option.exists(
    Exit.findErrorOption(exit),
    (error) =>
      !isNotRegistered(error) && failureGotToken({ errorTag: error._tag, ...failureStatus(error) }),
  );

/**
 * Provides `PluginGitHub`: the core's GitHub services, limited to the repositories of the current
 * instance's registry. Each request moves the instance's backoff on a rate limit, asks the access
 * check for a refusal, and records whether the personal identity's token could be used.
 */
export const pluginGitHubLayer: Layer.Layer<
  PluginGitHub,
  never,
  | CurrentInstance
  | GitHubBackoff
  | GitHubIdentity
  | GitHubItemWriter
  | GitHubLabelWriter
  | GitHubPolling
  | GitHubRest
  | GitHubTokenRecord
> = Layer.effect(
  PluginGitHub,
  Effect.gen(function* () {
    const instances = yield* CurrentInstance;
    const backoff = yield* GitHubBackoff;
    const identity = yield* GitHubIdentity;
    const polling = yield* GitHubPolling;
    const items = yield* GitHubItemWriter;
    const labels = yield* GitHubLabelWriter;
    const rest = yield* GitHubRest;
    const tokens = yield* GitHubTokenRecord;
    const app = yield* Effect.serviceOption(GitHubApp);
    // Without a GitHub App, as with a personal identity, there is no access check to request.
    const access = yield* Effect.serviceOption(GitHubAccess);
    const refused = Option.match(access, { onNone: () => Effect.void, onSome: ({ hint }) => hint });

    /** Fails, before any request, when `repository` isn't in the current registry. */
    const registered = Effect.fn("PluginGitHub.registered")(function* (repository: RepositoryName) {
      const { config } = yield* instances.get;
      const canonical = canonicalRepositoryName(repository);
      if (config.repos.some(({ name }) => canonicalRepositoryName(name) === canonical)) return;
      yield* Effect.logWarning("Refused a plugin's GitHub request for an unregistered repository", {
        repository,
      });
      return yield* RepositoryNotRegisteredError.make({
        repository,
        message: `${repository} isn't a registered repository`,
      });
    });

    /** Observes the outcome of a request: the backoff, the access check and the token record. */
    const observe = <A, E extends { readonly _tag: string }>(
      effect: Effect.Effect<A, E>,
    ): Effect.Effect<A, E> =>
      backoff.observe(effect).pipe(
        Effect.onExit((exit) =>
          Effect.gen(function* () {
            const error = Exit.findErrorOption(exit);
            if (Option.isSome(error) && isTokenUnavailable(error.value)) {
              return yield* tokens.unavailable(error.value.message);
            }
            if (gotToken(exit)) yield* tokens.available;
            if (
              Option.isSome(error) &&
              isAccessRefusal({ errorTag: error.value._tag, ...failureStatus(error.value) })
            ) {
              yield* Effect.logInfo(
                "GitHub refused a plugin's request; requesting an access check",
                { errorTag: error.value._tag },
              );
              yield* refused;
            }
          }),
        ),
      );

    /** Lends `method`, which takes a repository first, for registered repositories only. */
    const lend =
      <Args extends ReadonlyArray<unknown>, A, E extends { readonly _tag: string }>(
        method: (repository: RepositoryName, ...args: Args) => Effect.Effect<A, E>,
      ) =>
      (repository: RepositoryName, ...args: Args) =>
        registered(repository).pipe(Effect.andThen(observe(method(repository, ...args))));

    const deliveries = Effect.fn("PluginGitHub.deliveries")(function* (
      service: GitHubApp["Service"],
      after: Parameters<GitHubApp["Service"]["deliveries"]>[0],
    ) {
      const read = yield* service.deliveries(after);
      let newest = Option.none<WebhookDeliveryId>();
      for (const delivery of read) {
        if (Option.isNone(newest) || BigInt(delivery.id) > BigInt(newest.value)) {
          newest = Option.some(delivery.id);
        }
      }
      const relevant = read.filter(
        (delivery) => delivery.event !== "ping" && Option.isSome(delivery.repositoryId),
      );
      const { config } = yield* instances.get;
      const covered =
        relevant.length === 0
          ? []
          : yield* service.projectAccess(config.repos.map(({ name }) => name));
      const names = new Map(
        covered.flatMap((project) =>
          project._tag === "CoveredProject"
            ? [[project.repositoryId, project.repository] as const]
            : [],
        ),
      );
      const named = relevant.flatMap((delivery) =>
        Option.toArray(
          Option.flatMap(delivery.repositoryId, (id) => Option.fromUndefinedOr(names.get(id))),
        ).map((repository) =>
          RepositoryDelivery.make({ id: delivery.id, event: delivery.event, repository }),
        ),
      );
      yield* Effect.logDebug("Read the App's webhook deliveries for a plugin", {
        deliveries: read.length,
        registered: named.length,
      });
      return { deliveries: named, newest } satisfies DeliveryPage;
    });

    const sendRest = Effect.fn("PluginGitHub.rest")(function* (
      repository: RepositoryName,
      request: HttpClientRequest.HttpClientRequest,
    ) {
      yield* Effect.annotateCurrentSpan({ repository, method: request.method });
      yield* registered(repository);
      const url = repositoryRestUrl(repository, request.url);
      if (Result.isFailure(url)) {
        yield* Effect.logWarning("Refused a plugin's REST request outside its repository", {
          repository,
          url: request.url,
          reason: url.failure,
        });
        return yield* GitHubApiError.make({
          operation: "send-rest-request",
          status: Option.none(),
          message: `The path ${request.url} isn't under ${repository}'s REST root: ${url.failure}`,
        });
      }
      const response = yield* observe(rest.send(HttpClientRequest.setUrl(request, url.success)));
      if (isAccessRefusal({ errorTag: "GitHubApiError", status: response.status })) {
        yield* Effect.logInfo(
          "GitHub refused a plugin's REST request; requesting an access check",
          {
            repository,
            status: response.status,
          },
        );
        yield* refused;
      }
      return response;
    });

    return PluginGitHub.of({
      kind: identity.kind,
      polling: {
        changes: lend(polling.changes),
        labels: lend(polling.labels),
        itemLabels: lend(polling.itemLabels),
        baseRefHead: lend(polling.baseRefHead),
        snapshot: lend(polling.snapshot),
        checkOpenIssues: lend(polling.checkOpenIssues),
        missingIssues: lend(polling.missingIssues),
      },
      items: { updateLabels: lend(items.updateLabels) },
      labels: { create: lend(labels.create) },
      app: Option.map(app, (service) => ({
        deliveries: (after) => observe(deliveries(service, after)),
        configureWebhook: (url) => observe(service.configureWebhook(url)),
      })),
      rest: sendRest,
      awaitBackoff: backoff.awaitBackoff,
      defer: backoff.defer,
    });
  }),
);

/** The facts of the `github` host service: the kind of the identity a configuration sets. */
const gitHubFacts = {
  tag: GitHubFacts,
  compute: (config: UsineConfig) => Effect.succeed({ kind: config.github.identity }),
};

/**
 * Provides the name and the facts of the optional host service `github` without its client, for
 * the registries that check configurations and don't run plugins.
 */
export const gitHubHostFacts: Layer.Layer<HostServices> = Layer.succeed(
  HostServices,
  HostServices.of({ entries: [unlentHostService("github", PluginGitHub, gitHubFacts)] }),
);

/**
 * The package of each optional host service that the server provides, by name: a plugin that
 * lists the service in `uses` names the package among its dependencies or peers.
 */
export const hostServicePackages: ReadonlyMap<string, string> = new Map([
  ["github", "@usine/github"],
]);

/** Returns the entry of the optional host service `github`, which lends `client`. */
export const gitHubHostService = (client: PluginGitHub["Service"]): HostServiceEntry =>
  hostService("github", PluginGitHub, client, gitHubFacts);

/**
 * Provides the optional host service `github`: `PluginGitHub`, and the kind of the identity that a
 * candidate configuration sets as its facts.
 */
export const gitHubHostServices: Layer.Layer<HostServices, never, PluginGitHub> = Layer.effect(
  HostServices,
  Effect.map(PluginGitHub, (client) =>
    HostServices.of({
      entries: [gitHubHostService(client)],
    }),
  ),
);
