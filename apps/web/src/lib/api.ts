import { clientConfig, clientFetch } from "./client";
import { AuthApi } from "@usine/api/auth";
import { UsineApi } from "@usine/api";
import { apiErrors, CrossSiteRequest, isApiError, OperationRefused } from "@usine/api/errors";
import { ApiVersionHeader, type ApiVersions } from "@usine/api/versions";
import { versionHandshake, webRelease } from "./version";
import { plainText } from "@usine/core/message";
import { Effect, Option, Schema } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { HttpApiClient } from "effect/http-api";

/**
 * Whether a 401 answer to the absolute `url` sends the browser to sign-in: for the session read and
 * for every path outside the authentication group. Sign-in steps, such as consuming a link, answer 401 with a
 * reason that the sign-in page shows.
 */
export const redirectsToSignIn = (url: string) => {
  const path = new URL(url).pathname;
  const { session, info } = AuthApi.endpoints;
  return (
    path === session.path || !path.startsWith(info.path.slice(0, info.path.lastIndexOf("/") + 1))
  );
};

export const apiUrls = () =>
  HttpApiClient.urlBuilder(UsineApi, { baseUrl: clientConfig().baseUrl.origin });

const crossSiteRequest = Schema.decodeUnknownOption(CrossSiteRequest);
const sessionToken = Schema.decodeUnknownOption(Schema.Struct({ csrf: Schema.NonEmptyString }));

const refreshCsrf = (client: HttpClient.HttpClient) =>
  HttpClient.transform(client, (send, request) =>
    Effect.gen(function* () {
      const response = yield* send;
      if (request.method === "GET" || response.status !== CrossSiteRequest.status) return response;
      const refusal = yield* Effect.map(response.json, crossSiteRequest);
      if (Option.isNone(refusal) || refusal.value.data.reason !== "csrf") return response;

      const config = clientConfig();
      const session = yield* client.get(config.baseUrl.origin + AuthApi.endpoints.session.path);
      if (session.status !== 200) return session;
      const token = yield* Effect.map(session.json, sessionToken);
      if (Option.isNone(token)) return response;
      config.credential.csrf = token.value.csrf;
      return yield* client.execute(request);
    }),
  );

const makeClient = () => {
  const config = clientConfig();
  return HttpApiClient.make(UsineApi, {
    baseUrl: config.baseUrl.origin,
    transformClient: (client) =>
      client.pipe(
        HttpClient.mapRequest((request) =>
          HttpClientRequest.setHeaders(request, {
            "x-usine-csrf": config.credential.csrf,
            [ApiVersionHeader]: webRelease,
          }),
        ),
        HttpClient.tap((response) =>
          Effect.sync(() => {
            if (response.status === 401 && redirectsToSignIn(response.request.url))
              config.onUnauthorized();
          }),
        ),
        refreshCsrf,
      ),
  });
};

type Clients = Effect.Success<ReturnType<typeof makeClient>>;
/** The operator group of the operator API client. */
export type Client = Clients["operator"];
/** The views group of the operator API client: one screen each. */
export type ViewsClient = Clients["views"];

/**
 * Whether a value is an operator API error that the client decoded, or an operation's own refusal,
 * which carries the operation's code.
 */
const isDecodedApiError = Schema.is(Schema.Union([...apiErrors, OperationRefused]));

/**
 * Returns the operator API error `error` as an `Error` that keeps its `code` and `data`, with the
 * plain text of its sentence as `message`. Returns any other failure as it is.
 */
const plainApiError = <E>(error: E): E | Error =>
  isDecodedApiError(error)
    ? Object.assign(new Error(plainText(error.message)), { code: error.code, data: error.data })
    : error;

/**
 * Runs `request`, until `signal` aborts, and rejects with its failure, through `plainApiError`. A
 * refusal of this UI's version switches the page to the version-mismatch screen.
 */
const run = <A, E>(
  request: Effect.Effect<A, E, HttpClient.HttpClient>,
  signal?: AbortSignal,
): Promise<A> =>
  Effect.runPromise(
    request.pipe(
      Effect.mapError(plainApiError),
      Effect.tapError((error) =>
        Effect.sync(() => {
          if (isApiError(error, "api.version_mismatch"))
            versionHandshake.mismatch(error.data.server);
        }),
      ),
      // No exporter sees the browser's spans, so a trace header would give each request span a
      // parent that no collector has.
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      // The default keeps the first `fetch` that it sees; this one reads `globalThis.fetch` on each
      // request, so a page that replaces it, such as a test, sees every request.
      Effect.provideService(FetchHttpClient.Fetch, clientFetch),
      Effect.provide(FetchHttpClient.layer),
    ),
    signal === undefined ? undefined : { signal },
  );

/**
 * Runs an operator API request, until `signal` aborts, and returns a Promise that rejects with the
 * API error as an `Error` that keeps its `code` and `data`, which `isApiError` checks.
 */
export const api = <A, E>(
  request: (client: Client) => Effect.Effect<A, E>,
  signal?: AbortSignal,
): Promise<A> =>
  run(
    Effect.flatMap(makeClient(), (client) => request(client.operator)),
    signal,
  );

/** Runs a request of the operator API's views group, as `api` does, until `signal` aborts. */
export const viewsApi = <A, E>(
  request: (client: ViewsClient) => Effect.Effect<A, E>,
  signal?: AbortSignal,
): Promise<A> =>
  run(
    Effect.flatMap(makeClient(), (client) => request(client.views)),
    signal,
  );

/** Runs a request of the operator API's conversation group, as `api` does. */
export const conversationApi = <A, E>(
  request: (client: Clients["conversation"]) => Effect.Effect<A, E>,
): Promise<A> => run(Effect.flatMap(makeClient(), (client) => request(client.conversation)));

/** Runs a request of the operator API's group of the member's computers, as `api` does. */
export const computerApi = <A, E>(
  request: (client: Clients["computer"]) => Effect.Effect<A, E>,
): Promise<A> => run(Effect.flatMap(makeClient(), (client) => request(client.computer)));

/** Runs a request of the operator API's walkthrough group, as `api` does, until `signal` aborts. */
export const walkthroughApi = <A, E>(
  request: (client: Clients["walkthrough"]) => Effect.Effect<A, E>,
  signal: AbortSignal,
): Promise<A> =>
  run(
    Effect.flatMap(makeClient(), (client) => request(client.walkthrough)),
    signal,
  );

/** Runs a request of the sign-in and members group, as `api` does. */
export const authApi = <A, E>(
  request: (client: Clients["authentication"]) => Effect.Effect<A, E>,
): Promise<A> => run(Effect.flatMap(makeClient(), (client) => request(client.authentication)));

export const readSession = async () => {
  const config = clientConfig();
  const session = await authApi((client) => client.session());
  config.credential.csrf = session.csrf;
  return session;
};

/** Runs a request of the setup group, as `api` does. */
export const setupApi = <A, E>(
  request: (client: Clients["setup"]) => Effect.Effect<A, E>,
): Promise<A> => run(Effect.flatMap(makeClient(), (client) => request(client.setup)));

/** Runs a request of the provider connections group, as `api` does. */
export const providersApi = <A, E>(
  request: (client: Clients["providers"]) => Effect.Effect<A, E>,
): Promise<A> => run(Effect.flatMap(makeClient(), (client) => request(client.providers)));

/** Runs a request of the operations group, as `api` does. */
export const operationsApi = <A, E>(
  request: (client: Clients["operations"]) => Effect.Effect<A, E>,
): Promise<A> => run(Effect.flatMap(makeClient(), (client) => request(client.operations)));

/** Reads the versions of the instance, which the page does before any other request. */
export const readVersions = (): Promise<ApiVersions> =>
  run(Effect.flatMap(makeClient(), (client) => client.versions.read()));

/** Returns the message of the value an `api` request rejected with. */
export const rejectionMessage = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);
