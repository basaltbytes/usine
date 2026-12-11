import { Schema } from "effect";
import { ApiError } from "./api-error.ts";

// provider

/** The server serves no provider connections. */
export class ProviderUnavailable extends ApiError<ProviderUnavailable>()(
  "provider.unavailable",
  503,
  {},
) {}

/** A destination refused or failed a provider request; `detail` is what it answered. */
export class ProviderRequestFailed extends ApiError<ProviderRequestFailed>()(
  "provider.request_failed",
  503,
  { detail: Schema.String },
) {}

/** The errors of provider connections. */
export const providerErrors = [ProviderUnavailable, ProviderRequestFailed] as const;
