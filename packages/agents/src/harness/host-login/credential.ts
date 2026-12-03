import type { ModelProvider } from "@usine/core/agent/provider";
import type { GatewayCredentialKind } from "@usine/core/worker";
import { type Brand, type Effect, type FileSystem, type Option, Schema } from "effect";

/** The variables of the orchestrator's environment that locate the harnesses' logins. */
export interface HostEnvironment {
  readonly HOME: string;
  readonly CLAUDE_CONFIG_DIR?: string | undefined;
  readonly CODEX_HOME?: string | undefined;
}

const Secret = Schema.Redacted(Schema.NonEmptyString);

/** An API key in a harness's login file. */
export class HostApiKey extends Schema.TaggedClass<
  HostApiKey,
  Brand.Brand<"@usine/agents/harness/host-login/HostApiKey">
>()("HostApiKey", {
  key: Secret,
  /** The login file that holds the key. */
  file: Schema.NonEmptyString,
}) {}

/** A subscription token without a refresh, such as a Claude setup token, in a login file. */
export class HostSubscriptionToken extends Schema.TaggedClass<
  HostSubscriptionToken,
  Brand.Brand<"@usine/agents/harness/host-login/HostSubscriptionToken">
>()("HostSubscriptionToken", {
  token: Secret,
  /** The login file that holds the token. */
  file: Schema.NonEmptyString,
}) {}

/** A ChatGPT login in Codex's `auth.json`, whose tokens refresh. */
export class HostChatGptLogin extends Schema.TaggedClass<
  HostChatGptLogin,
  Brand.Brand<"@usine/agents/harness/host-login/HostChatGptLogin">
>()("HostChatGptLogin", {
  /** The `auth.json` that holds the login's tokens. */
  file: Schema.NonEmptyString,
}) {}

/** A credential that a harness's login on the orchestrator host holds for a provider. */
export const HostCredential = Schema.Union([HostApiKey, HostSubscriptionToken, HostChatGptLogin]);
export type HostCredential = typeof HostCredential.Type;

/** Returns the kind of `credential`: an API key, or a subscription. */
export const hostCredentialKind = (credential: HostCredential): GatewayCredentialKind =>
  credential._tag === "HostApiKey" ? "api-key" : "subscription";

/** A harness's login file that can't be read or parsed. The message contains no credential. */
export class HostLoginUnreadable extends Schema.TaggedError<
  HostLoginUnreadable,
  Brand.Brand<"@usine/agents/harness/host-login/HostLoginUnreadable">
>("@usine/agents/HostLoginUnreadable")("HostLoginUnreadable", {
  file: Schema.String,
  message: Schema.NonEmptyString,
}) {}

/** Where a harness keeps its login for `provider` on the host, and how to read it. */
export interface HostLogin {
  readonly provider: ModelProvider;
  /** Returns the login file in `environment`. */
  readonly file: (environment: HostEnvironment) => string;
  /** Reads the credential in `file`; `None` for a missing or empty file, or one without it. */
  readonly read: (
    file: string,
  ) => Effect.Effect<Option.Option<HostCredential>, HostLoginUnreadable, FileSystem.FileSystem>;
  /** What the operator does to connect the provider, as a sentence clause. */
  readonly missing: string;
}
