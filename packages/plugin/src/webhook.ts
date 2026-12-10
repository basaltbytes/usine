import { type Brand, type DateTime, Schema } from "effect";
import { SecretId } from "./host.ts";

/** The largest body that a plugin's webhook can declare: 25 MiB. */
export const MAX_WEBHOOK_BODY = 25 * 1024 * 1024;

/**
 * How the server verifies a delivery: `hmac-sha256` checks the HMAC-SHA256 of the raw body, in
 * hexadecimal after `prefix`, in the request header `header`; `bearer` checks the token of the
 * `Authorization: Bearer` header. Both compare against the plugin's secret `secret`.
 */
export const WebhookSignature = Schema.Union([
  Schema.Struct({
    scheme: Schema.Literal("hmac-sha256"),
    /** A lowercase header name, such as `x-hub-signature-256`. */
    header: Schema.String.check(
      Schema.isPattern(/^[a-z0-9][a-z0-9-]*$/u, { message: "Expected a lowercase header name" }),
    ),
    /** What the header holds before the digest, such as `sha256=`. */
    prefix: Schema.OptionFromNullOr(Schema.NonEmptyString),
    secret: SecretId,
  }),
  Schema.Struct({ scheme: Schema.Literal("bearer"), secret: SecretId }),
]);

export type WebhookSignature = typeof WebhookSignature.Type;

/** A plugin's webhook entry point, served at `POST /webhooks/<plugin name>`. */
export const WebhookDeclaration = Schema.Struct({
  signature: WebhookSignature,
  /** The largest body that the server reads, in bytes: at least 1, at most 25 MiB. */
  maxBody: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_WEBHOOK_BODY })),
});

export type WebhookDeclaration = typeof WebhookDeclaration.Type;

/** A verified delivery to a plugin's webhook entry point. */
export interface WebhookDelivery {
  /** The request's headers, lowercase, without the signature header and `Authorization`. */
  readonly headers: Readonly<Record<string, string>>;
  /** The raw body, as the signature was verified over it. */
  readonly body: Uint8Array;
  readonly receivedAt: DateTime.Utc;
}

/**
 * A delivery that the source refuses because it doesn't hold what the tool sends, such as a body
 * that isn't JSON. The server answers 400.
 */
export class DeliveryRefused extends Schema.TaggedError<
  DeliveryRefused,
  Brand.Brand<"@usine/plugin/webhook/DeliveryRefused">
>()("DeliveryRefused", {
  message: Schema.String,
}) {}
