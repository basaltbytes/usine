import type { GitHubAppSecrets, LocalSecretsError } from "@usine/github/local-secrets";
import { OperatorLogin } from "@usine/core/operator";
import { Config, Context, Effect, Layer, Option, Redacted, Schema } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import {
  GitHubAuthorizationFailed,
  GitHubAuthorizationRefused,
  GitHubSignInUnavailable,
  PollTooSoon,
} from "@usine/api/errors";
import { apiError } from "@usine/api/messages";
import { GitHubUser } from "./model.ts";

const ClientId = Schema.NonEmptyString;
const DeviceCode = Schema.Struct({
  device_code: Schema.RedactedFromValue(Schema.NonEmptyString),
  user_code: Schema.NonEmptyString,
  verification_uri: Schema.String.check(Schema.isPattern(/^https:\/\/github\.com\//u)),
  expires_in: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3600 })),
  interval: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 60 })),
});
const AccessToken = Schema.Struct({
  access_token: Schema.RedactedFromValue(Schema.NonEmptyString),
});
const OAuthFailure = Schema.Struct({ error: Schema.String });
export class GitHubSignIn extends Context.Service<
  GitHubSignIn,
  {
    readonly available: Effect.Effect<boolean>;
    readonly authorizeUrl: (
      state: string,
      callback: string,
    ) => Effect.Effect<string, GitHubSignInUnavailable>;
    readonly web: (
      code: string,
      callback: string,
    ) => Effect.Effect<
      GitHubUser,
      GitHubSignInUnavailable | GitHubAuthorizationFailed | GitHubAuthorizationRefused
    >;
    readonly device: Effect.Effect<
      typeof DeviceCode.Type,
      GitHubSignInUnavailable | GitHubAuthorizationFailed
    >;
    /**
     * Returns the account that authorized the device code, or `None` while authorization is
     * pending. Fails with `auth.poll_too_soon` when GitHub asks to slow down.
     */
    readonly poll: (
      code: Redacted.Redacted<string>,
    ) => Effect.Effect<
      Option.Option<GitHubUser>,
      GitHubSignInUnavailable | GitHubAuthorizationFailed | GitHubAuthorizationRefused | PollTooSoon
    >;
    readonly lookup: (login: OperatorLogin) => Effect.Effect<GitHubUser, GitHubAuthorizationFailed>;
  }
>()("@usine/server/auth/github/GitHubSignIn") {}

export const githubSignInLayer = (
  file: Effect.Effect<Option.Option<GitHubAppSecrets>, LocalSecretsError> = Effect.succeedNone,
) =>
  Layer.effect(
    GitHubSignIn,
    Effect.gen(function* () {
      const httpClient = yield* HttpClient.HttpClient;
      const client = HttpClient.filterStatusOk(httpClient);
      const config = yield* Config.all({
        clientId: Config.option(Config.schema(ClientId, "USINE_GITHUB_CLIENT_ID")),
        clientSecret: Config.option(Config.Redacted("USINE_GITHUB_CLIENT_SECRET")),
      }).pipe(
        Effect.mapError(() =>
          apiError(GitHubSignInUnavailable, { reason: "invalid_configuration" }),
        ),
      );
      const configuration = Effect.gen(function* () {
        if (Option.isSome(config.clientId) && Option.isSome(config.clientSecret)) return config;
        const saved = yield* file.pipe(
          Effect.mapError(() =>
            apiError(GitHubSignInUnavailable, { reason: "unreadable_credentials" }),
          ),
        );
        return {
          clientId: Option.orElse(config.clientId, () =>
            Option.flatMap(saved, (value) => value.clientId),
          ),
          clientSecret: Option.orElse(config.clientSecret, () =>
            Option.flatMap(saved, (value) => value.clientSecret),
          ),
        };
      });
      const credentials = Effect.gen(function* () {
        const config = yield* configuration;
        if (Option.isNone(config.clientId) || Option.isNone(config.clientSecret))
          return yield* apiError(GitHubSignInUnavailable, { reason: "not_configured" });
        return { id: config.clientId.value, secret: config.clientSecret.value };
      });
      const request = <A, I>(
        req: HttpClientRequest.HttpClientRequest,
        schema: Schema.Codec<A, I>,
      ) =>
        client
          .execute(
            req.pipe(
              HttpClientRequest.setHeaders({ accept: "application/json", "user-agent": "usine" }),
            ),
          )
          .pipe(
            Effect.flatMap(HttpClientResponse.schemaBodyJson(schema)),
            Effect.timeout("15 seconds"),
            Effect.mapError(() => apiError(GitHubAuthorizationFailed, {})),
          );
      const revoke = Effect.fn("GitHubSignIn.revoke")(function* (token: Redacted.Redacted<string>) {
        const { id, secret } = yield* credentials;
        yield* Effect.annotateCurrentSpan({ clientId: id });
        yield* client
          .execute(
            HttpClientRequest.delete(
              `https://api.github.com/applications/${encodeURIComponent(id)}/token`,
            ).pipe(
              HttpClientRequest.basicAuth(id, secret),
              HttpClientRequest.setHeaders({
                accept: "application/vnd.github+json",
                "user-agent": "usine",
              }),
              HttpClientRequest.bodyJsonUnsafe({ access_token: Redacted.value(token) }),
            ),
          )
          .pipe(Effect.timeout("15 seconds"));
        yield* Effect.logDebug("GitHub user token revoked", { clientId: id });
      });
      const identity = (token: Redacted.Redacted<string>) =>
        request(
          HttpClientRequest.get("https://api.github.com/user").pipe(
            HttpClientRequest.bearerToken(token),
          ),
          GitHubUser,
        ).pipe(
          Effect.ensuring(
            revoke(token).pipe(
              Effect.interruptible,
              Effect.catch((error) =>
                Effect.logWarning("Could not revoke the GitHub user token", {
                  reason: "_tag" in error ? error._tag : error.code,
                }),
              ),
              Effect.ensuring(Effect.sync(() => Redacted.wipeUnsafe(token))),
            ),
          ),
        );
      const exchange = (fields: Record<string, string>) =>
        request(
          HttpClientRequest.post("https://github.com/login/oauth/access_token").pipe(
            HttpClientRequest.bodyUrlParams(fields),
          ),
          Schema.Union([AccessToken, OAuthFailure]),
        );
      return GitHubSignIn.of({
        available: configuration.pipe(
          Effect.map((value) => Option.isSome(value.clientId) && Option.isSome(value.clientSecret)),
          Effect.catch((error) =>
            Effect.logWarning("GitHub sign-in credentials need repair", {
              reason: error.data.reason,
            }).pipe(Effect.as(false)),
          ),
        ),
        authorizeUrl: Effect.fn("GitHubSignIn.authorizeUrl")(function* (state, callback) {
          const { id } = yield* credentials;
          const params = new URLSearchParams({ client_id: id, redirect_uri: callback, state });
          return `https://github.com/login/oauth/authorize?${params}`;
        }),
        web: Effect.fn("GitHubSignIn.web")(function* (code, callback) {
          const { id, secret } = yield* credentials;
          const result = yield* exchange({
            client_id: id,
            client_secret: Redacted.value(secret),
            code,
            redirect_uri: callback,
          });
          if ("error" in result)
            return yield* apiError(GitHubAuthorizationRefused, { flow: "web" });
          return yield* identity(result.access_token);
        }),
        device: Effect.gen(function* () {
          const { id } = yield* credentials;
          return yield* request(
            HttpClientRequest.post("https://github.com/login/device/code").pipe(
              HttpClientRequest.bodyUrlParams({ client_id: id }),
            ),
            DeviceCode,
          );
        }),
        poll: Effect.fn("GitHubSignIn.poll")(function* (code) {
          const { id } = yield* credentials;
          const result = yield* exchange({
            client_id: id,
            device_code: Redacted.value(code),
            grant_type: "urn:ietf:params:oauth:grant-type:device_code",
          });
          if ("error" in result) {
            if (result.error === "authorization_pending") return Option.none();
            if (result.error === "slow_down") return yield* apiError(PollTooSoon, {});
            return yield* apiError(GitHubAuthorizationRefused, { flow: "device" });
          }
          const memberIdentity = yield* identity(result.access_token);
          return Option.some(memberIdentity);
        }),
        lookup: Effect.fn("GitHubSignIn.lookup")((login) =>
          request(
            HttpClientRequest.get(`https://api.github.com/users/${encodeURIComponent(login)}`),
            GitHubUser,
          ),
        ),
      });
    }),
  );
