import type { WebhookDeclaration } from "@usine/plugin/webhook";
import { Effect, Option, Redacted } from "effect";

const HEX_DIGEST = /^[a-f0-9]{64}$/u;
const BEARER = /^Bearer (.+)$/u;
const encoder = new TextEncoder();

/** The header that carries a delivery's signature under `declaration`, in lowercase. */
const signatureHeader = ({ signature }: WebhookDeclaration): string =>
  signature.scheme === "hmac-sha256" ? signature.header : "authorization";

/**
 * Returns `headers` without the signature that `declaration` names and without `Authorization`,
 * as a plugin's `delivered` receives them.
 */
export const deliveryHeaders = (
  declaration: WebhookDeclaration,
  headers: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> => {
  const removed = new Set(["authorization", signatureHeader(declaration)]);
  return Object.fromEntries(
    Object.entries(headers).filter(([name]) => !removed.has(name.toLowerCase())),
  );
};

/**
 * The signature that a delivery carries under `declaration`, as it is to be verified: the bytes
 * of an HMAC digest, or of a bearer token. Undefined when the header is missing or malformed.
 */
const carried = (
  declaration: WebhookDeclaration,
  headers: Readonly<Record<string, string>>,
): Uint8Array<ArrayBuffer> | undefined => {
  const { signature } = declaration;
  if (signature.scheme === "bearer") {
    const token = BEARER.exec(headers.authorization ?? "")?.[1];
    return token === undefined ? undefined : encoder.encode(token);
  }
  const value = headers[signature.header];
  const prefix = Option.getOrElse(signature.prefix, () => "");
  if (value === undefined || !value.startsWith(prefix)) return undefined;
  const digest = value.slice(prefix.length);
  if (!HEX_DIGEST.test(digest)) return undefined;
  return Uint8Array.from(digest.match(/../gu) ?? [], (pair) => Number.parseInt(pair, 16));
};

/**
 * Whether a delivery's `headers` carry a well-formed signature under `declaration`, which the
 * server checks before it reads the body.
 */
export const carriesSignature = (
  declaration: WebhookDeclaration,
  headers: Readonly<Record<string, string>>,
): boolean => carried(declaration, headers) !== undefined;

/** Whether `a` and `b` hold the same bytes, in a time that doesn't depend on where they differ. */
const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let index = 0; index < a.length; index++) difference |= (a[index] ?? 0) ^ (b[index] ?? 0);
  return difference === 0;
};

const sha256 = (bytes: Uint8Array<ArrayBuffer>) =>
  Effect.promise(() => crypto.subtle.digest("SHA-256", bytes)).pipe(
    Effect.map((digest) => new Uint8Array(digest)),
  );

/**
 * Whether a delivery's `headers` carry a valid signature of its raw `body` under `declaration`,
 * with `secret`. `hmac-sha256` verifies the digest with Web Crypto, which compares in constant
 * time; `bearer` compares the SHA-256 digests of the token and the secret in constant time, so
 * the comparison doesn't reveal the secret's length either. A missing or malformed header is
 * invalid.
 */
export const verifySignature = Effect.fn("PluginWebhook.verifySignature")(function* (
  declaration: WebhookDeclaration,
  headers: Readonly<Record<string, string>>,
  body: Uint8Array,
  secret: Redacted.Redacted,
) {
  yield* Effect.annotateCurrentSpan({ scheme: declaration.signature.scheme });
  const signature = carried(declaration, headers);
  if (signature === undefined) return false;
  const key = encoder.encode(String(Redacted.value(secret)));
  if (declaration.signature.scheme === "bearer") {
    const [expected, received] = yield* Effect.all([sha256(key), sha256(signature)]);
    return sameBytes(expected, received);
  }
  const hmac = yield* Effect.promise(() =>
    crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["verify"]),
  );
  // Web Crypto takes a body backed by an `ArrayBuffer`, which a copy is.
  const signed = new Uint8Array(body);
  return yield* Effect.promise(() => crypto.subtle.verify("HMAC", hmac, signature, signed));
});
