import {
  catalog,
  claudeHome,
  codexHome,
  type HostCredential,
  hostCredential,
  hostCredentialKind,
  type HostEnvironment,
  hostLoginFor,
} from "@usine/agents/harness";
import type { Harness } from "@usine/core/agent/brain";
import {
  CredentialUpstream,
  type GatewaySlot,
  type ModelProvider,
} from "@usine/core/agent/provider";
import { credentialRequest } from "@usine/core/credential/request";
import { CALLER_CREDENTIAL_HEADERS } from "@usine/gateway/admin";
import {
  AnthropicSubscriptionToken,
  ApiKey,
  CHATGPT_TOKEN_URL,
  CHATGPT_UPSTREAM,
  type ChatGptTokens,
  ChatGptRefreshFailed,
  ChatGptLogin,
  HostFilePath,
  LlmProvider,
  llmUpstream,
  passingHeaders,
  readAuthFile,
  refreshChatGptTokens,
  withChatGptAccess,
  withStaticCredential,
  writeAuthFile,
} from "@usine/gateway/llm";
import {
  type Array as Arr,
  Context,
  DateTime,
  Effect,
  FileSystem,
  Option,
  Redacted,
  Schema,
  Semaphore,
  Stream,
} from "effect";
import { SecureRandom } from "effect/crypto";
import { Headers, HttpClient } from "effect/http";
import { executeWebRequest } from "../web-request.ts";
import { type ModelRoute, ModelRouteError, type SupervisorRoute } from "./route.ts";

/** Where the host route sends requests: the catalog's upstreams and the ChatGPT backend by default. */
export interface HostRouteOptions {
  /** The orchestrator's environment, which locates the harnesses' login files. */
  readonly environment: HostEnvironment;
  /** Base URLs that replace the catalog upstream of each protocol of a slot. */
  readonly upstreams?: Readonly<Partial<Record<GatewaySlot, string>>>;
  /** The base URL that replaces the ChatGPT backend for a ChatGPT login. */
  readonly chatGptUpstream?: string;
  /** The OAuth token endpoint at which a ChatGPT login refreshes. */
  readonly tokenUrl?: string;
}

const failed = (message: string) => ModelRouteError.make({ message });

/** Whether the access token of `tokens` has expired at `now`; a token without `exp` hasn't. */
const expired = (tokens: ChatGptTokens, now: DateTime.Utc) =>
  Option.exists(tokens.expiresAt, (expiresAt) => !DateTime.isGreaterThan(expiresAt, now));

const decodeHostFile = Schema.decodeUnknownOption(HostFilePath);

/**
 * Opens the model route on the orchestrator host: each request goes to the provider with the
 * credential of the host's harness login for its slot, which the route reads at each call, so a
 * login connected or removed since the last call applies. It sends requests with the gateway's
 * upstream and header rules, and fails on a redirect, which it doesn't follow. A ChatGPT
 * login's access token is used while it's valid; an expired one, or one that the upstream
 * refuses with 401, is refreshed once, under a lock, unless the file already holds another.
 */
export const hostModelRoute = Effect.fn("HostModelRoute.open")(function* (
  options: HostRouteOptions,
) {
  const fs = yield* FileSystem.FileSystem;
  const random = yield* SecureRandom.SecureRandom;
  const client = yield* HttpClient.HttpClient;
  const tokenUrl = options.tokenUrl ?? CHATGPT_TOKEN_URL;
  const lock = yield* Semaphore.make(1);
  /** The access tokens that a 401 already refreshed, so another 401 for one refreshes nothing. */
  const refused = new Set<string>();
  const withHost = <A, E>(
    effect: Effect.Effect<A, E, FileSystem.FileSystem | SecureRandom.SecureRandom>,
  ) =>
    effect.pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(SecureRandom.SecureRandom, random),
    );

  const read = (slot: GatewaySlot) =>
    withHost(hostCredential(options.environment, slot)).pipe(
      Effect.mapError((error) =>
        failed(`Can't read the host login in ${error.file}: ${error.message}`),
      ),
    );

  const credential = Effect.fn("HostModelRoute.credential")(function* (slot: GatewaySlot) {
    yield* Effect.annotateCurrentSpan({ slot });
    const found = yield* read(slot);
    const kind = Option.map(found, hostCredentialKind);
    yield* Effect.logInfo("The orchestrator host model route read the host login of a slot", {
      slot,
      credential: Option.getOrElse(kind, () => "none"),
    });
    return kind;
  });

  // Keep one rotation if persistence failed. A different login on disk always takes precedence.
  let unsaved: { file: string; original: ChatGptTokens; renewed: ChatGptTokens } | undefined;

  const readTokens = (file: string) =>
    withHost(readAuthFile(file)).pipe(Effect.mapError((error) => failed(error.message)));

  const effectiveTokens = (file: string, disk: ChatGptTokens) =>
    unsaved?.file === file &&
    Redacted.value(unsaved.original.accessToken) === Redacted.value(disk.accessToken) &&
    Redacted.value(unsaved.original.refreshToken) === Redacted.value(disk.refreshToken)
      ? unsaved.renewed
      : disk;

  /** Reads the ChatGPT login in `file`, and refreshes it first if its access token expired. */
  const chatGptTokens = Effect.fn("HostModelRoute.chatGptTokens")(function* (file: string) {
    const disk = yield* readTokens(file);
    const tokens = effectiveTokens(file, disk);
    const now = yield* DateTime.now;
    if (!expired(tokens, now)) return tokens;
    return yield* refresh(file, tokens.accessToken, "expired");
  });

  /**
   * Refreshes the ChatGPT login in `file` under the lock, unless the file no longer holds
   * `stale`, and writes the new tokens back. Runs uninterruptibly: once the token endpoint has
   * rotated the refresh token, only writing the new one keeps the login usable.
   */
  const refresh = (file: string, stale: Redacted.Redacted<string>, reason: "expired" | "refused") =>
    Effect.gen(function* () {
      const disk = yield* readTokens(file);
      const current = effectiveTokens(file, disk);
      if (Redacted.value(current.accessToken) !== Redacted.value(stale)) {
        yield* Effect.logInfo(
          "The orchestrator host model route already has a newer ChatGPT access token",
          { authFile: file },
        );
        return current;
      }
      yield* Effect.logInfo("Refreshing the ChatGPT login of the orchestrator host model route", {
        authFile: file,
        reason,
      });
      const refreshed = yield* refreshChatGptTokens(tokenUrl, current).pipe(
        Effect.provideService(HttpClient.HttpClient, client),
        Effect.timeoutOrElse({
          duration: "30 seconds",
          orElse: () =>
            ChatGptRefreshFailed.make({
              rejected: Option.none(),
              message: "the token endpoint timed out after 30 seconds",
            }),
        }),
        Effect.tapError((error) =>
          Effect.logError(
            "Could not refresh the ChatGPT login of the orchestrator host model route",
            {
              authFile: file,
              rejected: Option.isSome(error.rejected),
              message: error.message,
            },
          ),
        ),
        Effect.mapError((error) =>
          failed(
            Option.isSome(error.rejected)
              ? `The token endpoint rejected the refresh token of the ChatGPT login in ${file}. Connect ChatGPT again.`
              : `Could not refresh the ChatGPT login in ${file}: ${error.message}`,
          ),
        ),
      );
      const written = yield* withHost(
        writeAuthFile(
          file,
          refreshed.tokens,
          refreshed.idToken,
          (inFile) => inFile === Redacted.value(disk.refreshToken),
        ),
      ).pipe(
        Effect.catchTag("ChatGptAuthFileError", (error) =>
          Effect.logError(
            "Could not save the refreshed ChatGPT login. The host route keeps it in memory until restart.",
            { authFile: file, message: error.message },
          ).pipe(Effect.as(false)),
        ),
      );
      unsaved = written ? undefined : { file, original: disk, renewed: refreshed.tokens };
      yield* Effect.logInfo("Refreshed the ChatGPT login of the orchestrator host model route", {
        authFile: file,
        rotated: refreshed.rotated,
        written,
      });
      return refreshed.tokens;
    }).pipe(Effect.uninterruptible, lock.withPermits(1));

  /** Returns the held provider for `credential`, with the upstream that serves it. */
  const heldFor = (slot: GatewaySlot, held: HostCredential) =>
    Effect.gen(function* () {
      switch (held._tag) {
        case "HostApiKey":
          return LlmProvider.make({
            upstream: Option.map(Option.fromUndefinedOr(options.upstreams?.[slot]), (url) =>
              CredentialUpstream.make(url),
            ),
            credential: ApiKey.make({ key: held.key }),
          });
        case "HostSubscriptionToken":
          return LlmProvider.make({
            upstream: Option.map(Option.fromUndefinedOr(options.upstreams?.[slot]), (url) =>
              CredentialUpstream.make(url),
            ),
            credential: AnthropicSubscriptionToken.make({ token: held.token }),
          });
        case "HostChatGptLogin": {
          const authFile = yield* Effect.fromOption(decodeHostFile(held.file)).pipe(
            Effect.mapError(() => failed(`${held.file} isn't an absolute path without spaces`)),
          );
          return LlmProvider.make({
            upstream: Option.some(
              CredentialUpstream.make(options.chatGptUpstream ?? CHATGPT_UPSTREAM),
            ),
            credential: ChatGptLogin.make({
              authFile,
              tokenUrl: CredentialUpstream.make(tokenUrl),
            }),
          });
        }
      }
    });

  interface ProviderPost {
    readonly base: CredentialUpstream;
    readonly upstream: URL;
    readonly body: string;
  }

  const send = (target: ProviderPost, headers: Headers.Headers, name: string) => {
    const value = headers[name];
    if (value === undefined) return Effect.fail(failed("Missing provider credential header"));
    const request = new Request(target.base, {
      method: "POST",
      body: target.body,
      headers: Headers.set(Headers.remove(headers, name), "content-type", "application/json"),
    });
    return executeWebRequest(
      client,
      credentialRequest(target.upstream, request, { name, value }),
    ).pipe(
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      Effect.mapError((error) => failed(`The provider request failed (${error.reason._tag})`)),
      Effect.tap((response) =>
        response.status >= 300 && response.status < 400
          ? Effect.logWarning(
              "The orchestrator host model route refused a provider's redirect, which it doesn't follow",
              { status: response.status },
            ).pipe(
              Effect.andThen(
                Effect.fail(
                  failed(
                    `The provider answered ${response.status} with a redirect, which the orchestrator host model route doesn't follow`,
                  ),
                ),
              ),
            )
          : Effect.void,
      ),
    );
  };

  /**
   * Sends a request with the ChatGPT login in `file`. When the backend refuses its access token
   * with 401 for the first time, refreshes the login and sends the request once more.
   */
  const sendChatGpt = Effect.fn("HostModelRoute.sendChatGpt")(function* (
    file: string,
    target: ProviderPost,
    incoming: Headers.Headers,
  ) {
    const tokens = yield* chatGptTokens(file);
    const first = yield* send(target, withChatGptAccess(tokens, incoming), "authorization");
    const presented = Redacted.value(tokens.accessToken);
    if (first.status !== 401 || refused.has(presented)) return first;
    refused.add(presented);
    yield* Effect.logWarning(
      "The ChatGPT backend refused the host login's access token; the orchestrator host model route refreshes it and sends the request again",
      { authFile: file },
    );
    yield* first.text.pipe(Effect.ignore);
    const renewed = yield* refresh(file, tokens.accessToken, "refused");
    return yield* send(target, withChatGptAccess(renewed, incoming), "authorization");
  });

  const request = Effect.fn("HostModelRoute.request")(function* (
    slot: GatewaySlot,
    path: string,
    body: string,
    headers: Readonly<Record<string, string>>,
    signal?: AbortSignal,
  ) {
    yield* Effect.annotateCurrentSpan({ slot, path });
    const provider = catalog.providers.find(slot);
    if (Option.isNone(provider)) return yield* failed(`No provider serves the slot ${slot}`);
    const protocol = provider.value.protocolFor(path);
    if (Option.isNone(protocol) || !protocol.value.allows("POST", path))
      return yield* failed(`${provider.value.label} doesn't serve POST ${path}`);
    const found = yield* read(slot);
    if (Option.isNone(found)) {
      yield* Effect.logWarning(
        "The orchestrator host model route refused a request: the host has no login for its slot",
        { slot },
      );
      return yield* failed(`The orchestrator host has no credential for ${provider.value.label}`);
    }
    const held = yield* heldFor(slot, found.value);
    const target = {
      base: Option.getOrElse(held.upstream, () => protocol.value.upstream),
      upstream: new URL(llmUpstream(held, protocol.value, path)),
      body,
    };
    const incoming = passingHeaders(
      provider.value,
      Headers.removeMany(Headers.fromInput(headers), [
        ...CALLER_CREDENTIAL_HEADERS,
        ...catalog.providers.keyHeaders,
        "chatgpt-account-id",
      ]),
    );
    const credential = held.credential;
    const response =
      credential._tag === "ChatGptLogin"
        ? yield* sendChatGpt(credential.authFile, target, incoming)
        : yield* send(
            target,
            withStaticCredential(credential, protocol.value.key, incoming),
            credential._tag === "ApiKey" ? protocol.value.key.header : "authorization",
          );
    return new Response(Stream.toReadableStreamWith(response.stream, Context.empty(), { signal }), {
      status: response.status,
      headers: response.headers,
    });
  });

  yield* Effect.logInfo("Opened the orchestrator host model route", {
    claudeHome: claudeHome(options.environment),
    codexHome: codexHome(options.environment),
  });
  const route: ModelRoute = { credential, request };
  return route;
});

/**
 * Returns why the host has no credential for any of `providers`, which `harness` calls, with
 * the fix, or `None` when a host login holds one. Reads the login files only.
 */
export const missingHostCredential = Effect.fn("HostModelRoute.missing")(function* (
  environment: HostEnvironment,
  harness: Harness,
  providers: Arr.NonEmptyReadonlyArray<ModelProvider>,
) {
  yield* Effect.annotateCurrentSpan({ harness });
  const reasons: Array<string> = [];
  for (const provider of providers) {
    const login = hostLoginFor(provider.slot);
    if (Option.isNone(login)) {
      reasons.push(`No host login holds a ${provider.label} credential.`);
      continue;
    }
    const file = login.value.file(environment);
    const found = yield* login.value.read(file).pipe(Effect.result);
    if (found._tag === "Success" && Option.isSome(found.success)) return Option.none<string>();
    reasons.push(
      found._tag === "Failure"
        ? `usine can't read ${file} (${found.failure.message}). Fix the file, or ${login.value.missing}`
        : `To fix it, ${login.value.missing}`,
    );
  }
  const labels = providers.map(({ label }) => label).join(" or ");
  return Option.some(
    `The supervisor's harness, ${harness}, has no ${labels} credential on this orchestrator host. ${reasons.join(" ")}`,
  );
});

/** The supervisor's route from the orchestrator host, in `options.environment`. */
export const hostSupervisorRoute = Effect.fn("HostModelRoute.supervisorRoute")(function* (
  options: HostRouteOptions,
) {
  const fs = yield* FileSystem.FileSystem;
  const route = yield* hostModelRoute(options);
  const supervisorRoute: SupervisorRoute = {
    kind: "host",
    open: Effect.succeed(route),
    missing: (harness, providers) =>
      missingHostCredential(options.environment, harness, providers).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
      ),
  };
  return supervisorRoute;
});
