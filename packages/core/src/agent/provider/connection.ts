import { BrandMark } from "../mark.ts";
import { GatewaySlot, type ModelProvider, ModelProviderId, SubscriptionLogin } from "./provider.ts";
import { Effect, Option, Schema } from "effect";

/** The credentials that a provider accepts on a destination. */
export const AcceptedCredentials = Schema.Struct({
  apiKey: Schema.Boolean,
  /** The subscription login that the provider accepts, or `null`. */
  login: Schema.NullOr(SubscriptionLogin),
});
export type AcceptedCredentials = typeof AcceptedCredentials.Type;

const entryFields = {
  id: ModelProviderId,
  /** The provider's display name, such as `Anthropic`. */
  label: Schema.NonEmptyString,
  accepts: AcceptedCredentials,
  /** The provider's mark, or `null`; a gateway from before marks omits it. */
  mark: Schema.NullOr(BrandMark).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
};

const connectionFields = {
  provider: GatewaySlot,
  credential: Schema.NullOr(Schema.Literals(["api-key", "subscription"])),
  expiresAt: Schema.NullOr(Schema.String),
  lastRefresh: Schema.NullOr(Schema.String),
  /** Omitted when the destination does not report whether the credential can refresh. */
  refreshable: Schema.optionalKey(Schema.Boolean),
};

/** A provider that a destination lists, and the state of its credential there. */
export const ProviderConnection = Schema.Struct({ ...connectionFields, ...entryFields });
export type ProviderConnection = typeof ProviderConnection.Type;

/**
 * Returns the ID, display name, accepted credentials, and mark of `provider`, as a destination
 * lists them.
 */
export const providerEntry = (provider: ModelProvider) => ({
  id: provider.id,
  label: provider.label,
  accepts: { apiKey: provider.accepts("api-key"), login: Option.getOrNull(provider.login) },
  mark: Option.getOrNull(provider.mark),
});
