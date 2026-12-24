import { jsonKey } from "@usine/core/json-key";
import { NodeCrypto } from "@effect/platform-node";
import { RepositoryName } from "@usine/core/repository";
import { GatewayDomain, WorkerName } from "@usine/core/worker";
import { freePort } from "../../../tooling/test/port.mts";
import { AttachmentId } from "../src/attachment/attachment.ts";
import { DateTime, Effect, Layer, Option, Redacted, Result, Schema } from "effect";
import { Base64Url } from "effect/encoding";
import { parseEgressAllowlist } from "../src/egress/egress.ts";
import { GITHUB_ORIGINS, type GitHubOrigins } from "../src/github/github.ts";
import { type ModelProviderCatalog, modelProviders } from "@usine/core/agent/provider";
import type { LlmProviders } from "../src/llm/llm.ts";
import { AdminToken, CallerKey, GatewaySettings, SettingsInForce } from "../src/settings.ts";

const DOMAIN = GatewayDomain.make("gw.test");
export const WORKER = WorkerName.make("worker-one");
export const OTHER_WORKER = WorkerName.make("worker-two");
export const REPOSITORY = RepositoryName.make("acme/demo");
export const OTHER_REPOSITORY = RepositoryName.make("acme/other");
export const ATTACHMENT = AttachmentId.make("attachment-one-0000000");
export const OTHER_ATTACHMENT = AttachmentId.make("attachment-two-0000000");
export const ADMIN_TOKEN_VALUE = "admin-token-for-tests-0123456789abcdef";
const CALLER_KEY_VALUE = "caller-key-for-tests-0123456789abcdef";

/** The test allowlist; `localhost` is listed so tests can check that the private-address check refuses it. */
const TEST_ALLOWLIST = ["registry.npmjs.org", "*.githubusercontent.com", "localhost"].join("\n");

/**
 * Returns test settings with the providers a test needs, and the same values in `SettingsInForce`.
 * The gateway serves the slots of `catalog`.
 */
export const settingsLayer = (
  providers: LlmProviders,
  callerKey: string = CALLER_KEY_VALUE,
  github: GitHubOrigins = GITHUB_ORIGINS,
  catalog: ModelProviderCatalog = modelProviders,
) =>
  SettingsInForce.layer.pipe(
    Layer.provideMerge(NodeCrypto.layer),
    Layer.provideMerge(
      Layer.effect(
        GatewaySettings,
        Effect.gen(function* () {
          return {
            domain: DOMAIN,
            github,
            catalog,
            providers,
            upstreams: {},
            egress: Result.getOrThrow(parseEgressAllowlist(TEST_ALLOWLIST)),
            adminToken: yield* Schema.decodeEffect(AdminToken)(ADMIN_TOKEN_VALUE),
            callerKey: yield* Schema.decodeEffect(CallerKey)(callerKey),
          };
        }),
      ),
    ),
  );

export const NO_PROVIDERS: LlmProviders = {};

/** Returns an unsigned JWT with `claims`, which is all the Gateway reads of a ChatGPT token. */
export const fakeJwt = (claims: Schema.Json) =>
  [
    Base64Url.encode(jsonKey({ alg: "none", typ: "JWT" })),
    Base64Url.encode(jsonKey(claims)),
    Base64Url.encode("signature"),
  ].join(".");

/** Returns an access token for the ChatGPT backend that expires at `expiresAt`, with `nonce` to tell tokens apart. */
export const chatGptAccessToken = (expiresAt: DateTime.Utc, nonce = "first") =>
  fakeJwt({ exp: Math.floor(DateTime.toEpochMillis(expiresAt) / 1000), nonce });

const decodeNonce = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ nonce: Schema.String })),
);

/** Returns the `nonce` claim of a token from `chatGptAccessToken` or `fakeJwt`, or `none`. */
export const nonceOf = (jwt: string): string =>
  Option.fromNullishOr(jwt.replace(/^Bearer /u, "").split(".")[1]).pipe(
    Option.flatMap((payload) => Result.getSuccess(Base64Url.decodeString(payload))),
    Option.flatMap(decodeNonce),
    Option.match({ onNone: () => "none", onSome: ({ nonce }) => nonce }),
  );

export const CHATGPT_ACCOUNT = "account-for-tests-0123";

/** Returns the text of a Codex `auth.json` with a ChatGPT login, as `codex login` writes it. */
export const authFileText = (tokens: { readonly access: string; readonly refresh: string }) =>
  `${jsonKey({
    auth_mode: "chatgpt",
    OPENAI_API_KEY: null,
    tokens: {
      id_token: fakeJwt({
        email: "operator@example.com",
        "https://api.openai.com/auth": { chatgpt_account_id: CHATGPT_ACCOUNT },
      }),
      access_token: tokens.access,
      refresh_token: tokens.refresh,
      account_id: CHATGPT_ACCOUNT,
    },
    last_refresh: "2026-10-01T00:00:00.000000Z",
  })}\n`;

export const secret = (value: string) => Redacted.make(value);

/** Returns three distinct loopback ports for the Gateway's listeners. */
export const freeGatewayPorts = Effect.all({ proxy: freePort, egress: freePort, admin: freePort });
