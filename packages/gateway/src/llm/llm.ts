import {
  CredentialUpstream,
  type GatewaySlot,
  type GatewayVariable,
  type KeyHeader,
  type ModelProvider,
  type ProviderProtocol,
} from "@usine/core/agent/provider";
import type { CredentialHeader } from "@usine/core/credential/request";
import type { GatewayCredentialKind } from "@usine/core/worker";
import { type Brand, Option, Redacted, Schema } from "effect";
import { Headers } from "effect/http";

const Secret = Schema.Redacted(Schema.NonEmptyString);

/** A static API key, sent in the key header of the protocol that serves each request. */
export class ApiKey extends Schema.TaggedClass<
  ApiKey,
  Brand.Brand<"@usine/gateway/llm/llm/ApiKey">
>()("ApiKey", {
  /** The nonempty API key. */
  key: Secret,
}) {}

/**
 * A Claude subscription token from `claude setup-token`, sent upstream as a bearer token with
 * the OAuth beta flag. The token is valid for one year and has no refresh token. Anthropic
 * doesn't document swapping a placeholder for one through a proxy; `test/placeholder-swap`
 * checks that it works.
 */
export class AnthropicSubscriptionToken extends Schema.TaggedClass<
  AnthropicSubscriptionToken,
  Brand.Brand<"@usine/gateway/llm/llm/AnthropicSubscriptionToken">
>()("AnthropicSubscriptionToken", {
  /** The nonempty Claude subscription token sent as a bearer token with the OAuth beta flag. */
  token: Secret,
}) {}

/** An absolute path to a file on the gateway host. */
export const HostFilePath = Schema.String.check(
  Schema.isPattern(/^\/\S*[^/\s]$/u, { message: "Expected an absolute file path" }),
).pipe(Schema.brand("HostFilePath"));
export type HostFilePath = typeof HostFilePath.Type;

/**
 * A ChatGPT login from `codex login`, read from the `auth.json` that Codex writes. The gateway
 * keeps its tokens in memory, refreshes them at `tokenUrl` before they expire, and writes the
 * rotated tokens back to `authFile`.
 */
export class ChatGptLogin extends Schema.TaggedClass<
  ChatGptLogin,
  Brand.Brand<"@usine/gateway/llm/llm/ChatGptLogin">
>()("ChatGptLogin", {
  /** The absolute path to a Codex ChatGPT auth file. Refreshes require write access to its directory. */
  authFile: HostFilePath,
  /** The OAuth token endpoint used to refresh this login. */
  tokenUrl: CredentialUpstream,
}) {}

/** The ChatGPT backend that serves Codex's routes with a ChatGPT login. */
export const CHATGPT_UPSTREAM = CredentialUpstream.make("https://chatgpt.com/backend-api/codex");

/** The gateway variable that replaces `CHATGPT_UPSTREAM`. */
export const CHATGPT_UPSTREAM_VARIABLE = "USINE_GATEWAY_CHATGPT_UPSTREAM";

/** The credential that the gateway holds for a provider: an API key, or a subscription login. */
export const LlmCredential = Schema.Union([ApiKey, AnthropicSubscriptionToken, ChatGptLogin]);
export type LlmCredential = typeof LlmCredential.Type;

/**
 * The credential that the gateway holds for a provider's slot, and the base URL that replaces the
 * upstream of each of the provider's protocols, if any.
 */
export class LlmProvider extends Schema.TaggedClass<
  LlmProvider,
  Brand.Brand<"@usine/gateway/llm/llm/LlmProvider">
>()("LlmProvider", {
  /** The upstream base for every protocol, such as a ChatGPT login's backend; `None` for the catalog's. */
  upstream: Schema.Option(CredentialUpstream),
  /** The API key or subscription login that replaces the caller token upstream. */
  credential: LlmCredential,
}) {}

/**
 * The providers that the gateway holds a credential for, by slot. Requests for another slot are
 * refused.
 */
export type LlmProviders = Readonly<Record<GatewaySlot, LlmProvider>>;

/** Returns the credential kind sent to the upstream: a subscription for a Claude token or a ChatGPT login. */
export const credentialKind = ({ credential }: LlmProvider): GatewayCredentialKind =>
  credential._tag === "ApiKey" ? "api-key" : "subscription";

/** The extra paths enabled by the login in the slot. */
export const loginAliases = (provider: ModelProvider, { credential }: LlmProvider) => {
  if (credential._tag === "ApiKey") return [];
  const login = credential._tag === "ChatGptLogin" ? "chatgpt" : "claude";
  return provider.credentials.flatMap((entry) =>
    entry._tag === "Subscription" && entry.login === login ? entry.aliases : [],
  );
};

export const llmBase = (held: LlmProvider, protocol: ProviderProtocol): CredentialUpstream =>
  Option.getOrElse(held.upstream, () => protocol.upstream);

/**
 * Returns the upstream URL of `rest`, a path that `protocol` serves, without the query. The ChatGPT
 * backend serves Codex's routes without `/v1`, so with a ChatGPT login `/v1/responses` is the
 * backend's `/responses`.
 */
export const llmUpstream = (held: LlmProvider, protocol: ProviderProtocol, rest: string) => {
  const path =
    held.credential._tag === "ChatGptLogin" && rest.startsWith("/v1/")
      ? rest.slice("/v1".length)
      : rest;
  return `${llmBase(held, protocol)}${path}`;
};

/**
 * Returns the request headers that pass to `provider`'s upstream: every header, or the content
 * headers and the ones that `passThrough` lists.
 */
export const passingHeaders = (provider: ModelProvider, headers: Headers.Headers) =>
  Headers.removeMany(
    headers,
    Object.keys(headers).filter((name) => !provider.passes(name)),
  );

/** Returns the gateway variable that sets the upstream of `held`'s credential, if any. */
export const upstreamVariable = (
  provider: ModelProvider,
  held: LlmProvider,
): Option.Option<GatewayVariable | typeof CHATGPT_UPSTREAM_VARIABLE> =>
  held.credential._tag === "ChatGptLogin"
    ? Option.some(CHATGPT_UPSTREAM_VARIABLE)
    : provider.upstreamVariable;

const OAUTH_BETA = "oauth-2025-04-20";

const withBeta = (incoming: Option.Option<string>, flag: string): string => {
  const flags = Option.match(incoming, {
    onNone: (): ReadonlyArray<string> => [],
    onSome: (value) =>
      value
        .split(",")
        .map((part) => part.trim())
        .filter((part) => part !== ""),
  });
  return (flags.includes(flag) ? flags : [...flags, flag]).join(",");
};

/** A credential sent as it's configured, without a refresh. */
export type StaticCredential = ApiKey | AnthropicSubscriptionToken;

/** Keeps the credential separate until the forwarder checks the destination. */
export interface LlmHeaders {
  readonly credential: CredentialHeader;
  readonly headers: Headers.Headers;
}

const combinedHeaders = ({ credential, headers }: LlmHeaders) =>
  Headers.set(headers, credential.name, credential.value);

const bearer = (token: Redacted.Redacted<string>): CredentialHeader => ({
  name: "authorization",
  value: `Bearer ${Redacted.value(token)}`,
});

/** Merges the OAuth beta flag into the harness's flags for a Claude subscription. */
export const staticCredentialHeaders = (
  credential: StaticCredential,
  key: KeyHeader,
  headers: Headers.Headers,
): LlmHeaders => {
  switch (credential._tag) {
    case "ApiKey":
      return {
        credential: { name: key.header, value: key.value(Redacted.value(credential.key)) },
        headers,
      };
    case "AnthropicSubscriptionToken":
      return {
        credential: bearer(credential.token),
        headers: Headers.set(
          headers,
          "anthropic-beta",
          withBeta(Headers.get(headers, "anthropic-beta"), OAUTH_BETA),
        ),
      };
  }
};

export const withStaticCredential = (
  credential: StaticCredential,
  key: KeyHeader,
  headers: Headers.Headers,
): Headers.Headers => combinedHeaders(staticCredentialHeaders(credential, key, headers));

/** A ChatGPT login's current access token and account, as Codex sends them to the ChatGPT backend. */
export interface ChatGptAccess {
  /** The current ChatGPT access token to send as a bearer token, redacted in diagnostics. */
  readonly accessToken: Redacted.Redacted<string>;
  /** The ChatGPT account or workspace ID, sent as `ChatGPT-Account-ID`; `None` if the login has none. */
  readonly accountId: Option.Option<string>;
}

/** Replaces the caller's account ID with the login's account ID, if any. */
export const chatGptHeaders = (access: ChatGptAccess, headers: Headers.Headers): LlmHeaders => ({
  credential: bearer(access.accessToken),
  headers: Option.match(access.accountId, {
    onNone: () => Headers.remove(headers, "chatgpt-account-id"),
    onSome: (accountId) => Headers.set(headers, "chatgpt-account-id", accountId),
  }),
});

export const withChatGptAccess = (
  access: ChatGptAccess,
  headers: Headers.Headers,
): Headers.Headers => combinedHeaders(chatGptHeaders(access, headers));

export {
  ChatGptAuthFileError,
  ChatGptTokens,
  jwtExpiry,
  readAuthFile,
  writeAuthFile,
} from "../chatgpt/auth-file.ts";
export {
  CHATGPT_TOKEN_URL,
  ChatGptRefreshFailed,
  type RefreshedChatGptTokens,
  refreshChatGptTokens,
} from "../chatgpt/refresh.ts";
