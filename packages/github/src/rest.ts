import { Clock, Context, Effect, Layer, Option } from "effect";
import { HttpClient, type HttpClientRequest, type HttpClientResponse } from "effect/http";
import { GitHubApiError, type GitHubError } from "./error.ts";
import { GitHubIdentity } from "./identity/identity.ts";
import { API_ROOT, authorized, statusError, transportError } from "./http.ts";

/** The root of GitHub's REST API, which every request of {@link GitHubRest} must be under. */
export const REST_ROOT = `${API_ROOT}/`;

/**
 * Sends REST requests to GitHub as the instance's identity. The orchestrator lends it to plugins
 * through `PluginGitHub.rest`, which limits it to the paths of registered repositories.
 */
export class GitHubRest extends Context.Service<
  GitHubRest,
  {
    /**
     * Sends `request`, whose URL must be under {@link REST_ROOT}, with the identity's token and
     * GitHub's headers. Returns every response that GitHub sends, except a 403 or 429 with a retry
     * time, which fails with `GitHubRateLimitError`. Fails with `GitHubApiError` when the request
     * can't be sent or its URL isn't under the root, without sending it.
     */
    readonly send: (
      request: HttpClientRequest.HttpClientRequest,
    ) => Effect.Effect<HttpClientResponse.HttpClientResponse, GitHubError>;
  }
>()("@usine/github/rest/GitHubRest") {
  /** Sends the requests through the HTTP client with the GitHub identity's token. */
  static readonly layer: Layer.Layer<GitHubRest, never, GitHubIdentity | HttpClient.HttpClient> =
    Layer.effect(
      GitHubRest,
      Effect.gen(function* () {
        const identity = yield* GitHubIdentity;
        const http = yield* HttpClient.HttpClient;
        return {
          send: Effect.fn("GitHubRest.send")(function* (
            request: HttpClientRequest.HttpClientRequest,
          ) {
            yield* Effect.annotateCurrentSpan({ method: request.method, url: request.url });
            if (!request.url.startsWith(REST_ROOT)) {
              return yield* GitHubApiError.make({
                operation: "send-rest-request",
                status: Option.none(),
                message: `Refused to send a request outside GitHub's REST API: ${request.url}`,
              });
            }
            const token = yield* identity.token;
            const response = yield* http
              .execute(authorized(token.value)(request))
              .pipe(Effect.mapError((error) => transportError("send-rest-request", error)));
            if (response.status === 403 || response.status === 429) {
              const now = yield* Clock.currentTimeMillis;
              const failure = statusError("send-rest-request", response, now);
              if (failure._tag === "GitHubRateLimitError") return yield* failure;
            }
            return response;
          }),
        };
      }),
    );
}
