import { jsonKey } from "@usine/core/json-key";
import { CommitSha, RepositoryName } from "@usine/core/repository";
import { DateTime, Effect, Layer, Redacted, Schema } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { GitHubApp } from "../../src/github-app.ts";
import { appIdentityLayer } from "../../src/identity/app.ts";
import type { GitHubIdentity } from "../../src/identity/identity.ts";
import { GitHubChecks } from "../../src/checks.ts";
import {
  AppSlug,
  Installation,
  InstallationId,
  InstallationToken,
  InstallationWide,
} from "../../src/installation.ts";

export const repository = RepositoryName.make("basaltbytes/usine");
const token = (actionsWrite: boolean) =>
  InstallationToken.make({
    actionsWrite,
    value: Redacted.make("item-writer-token"),
    expiresAt: DateTime.makeUnsafe("2026-09-01T22:00:00Z"),
    scope: InstallationWide.make(),
  });

const appLayer = (actionsWrite: boolean) =>
  Layer.succeed(GitHubApp)({
    installation: Effect.succeed(
      Installation.make({
        id: InstallationId.make(77),
        accountLogin: "basaltbytes",
        appSlug: AppSlug.make("usine-basaltbytes"),
        workflows: "granted",
        statuses: "granted",
        checks: "granted",
        actions: actionsWrite ? "granted" : "withheld",
      }),
    ),
    repositories: Effect.die("unused installation repositories"),
    installationToken: Effect.succeed(token(actionsWrite)),
    botAccount: Effect.die("unused"),
    projectAccess: () => Effect.die("unused"),
    installationUrl: Effect.die("unused installation URL"),
    configureWebhook: () => Effect.die("unused webhook configuration"),
    deliveries: () => Effect.die("unused webhook deliveries"),
    workerToken: () => Effect.die("unused"),
  });

/** The App identity of the App `usine-basaltbytes`, which posts the check runs left out of CI. */
export const identityLayer = appIdentityLayer.pipe(Layer.provide(appLayer(true)));
export const withoutActions = appIdentityLayer.pipe(Layer.provide(appLayer(false)));

export const head = CommitSha.make("a".repeat(40));
export const withClient = (
  respond: (url: string, method: string, accept: string | undefined) => Response,
  identity: Layer.Layer<GitHubIdentity> = identityLayer,
) =>
  GitHubChecks.layer.pipe(
    Layer.provide(identity),
    Layer.provide(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              respond(request.url, request.method, request.headers["accept"]),
            ),
          ),
        ),
      ),
    ),
  );
const GraphqlRequest = Schema.Struct({ query: Schema.String, variables: Schema.Unknown });
const decodeGraphqlRequest = Schema.decodeEffect(Schema.fromJsonString(GraphqlRequest));

/** Provides `GitHubChecks` with a client that answers each GraphQL request from its body. */
export const withClientRequest = (
  respond: (body: typeof GraphqlRequest.Type) => Response,
  identity: Layer.Layer<GitHubIdentity> = identityLayer,
) =>
  GitHubChecks.layer.pipe(
    Layer.provide(identity),
    Layer.provide(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          decodeGraphqlRequest(
            request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "",
          ).pipe(
            Effect.orDie,
            Effect.map((body) => HttpClientResponse.fromWeb(request, respond(body))),
          ),
        ),
      ),
    ),
  );
export const json = (value: Schema.Json) =>
  new Response(jsonKey(value), {
    headers: { "content-type": "application/json" },
  });
