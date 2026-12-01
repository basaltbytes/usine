// Request authentication: GitHub webhook HMAC-SHA256 and Google OIDC JWT verification.
import { createHmac, createPublicKey, timingSafeEqual, verify } from "node:crypto";

const GOOGLE_JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const GOOGLE_ISSUERS = new Set(["https://accounts.google.com", "accounts.google.com"]);
const JWKS_TTL_MS = 5 * 60 * 1000;
const JWKS_MIN_REFRESH_INTERVAL_MS = 60 * 1000;
const HEX_SHA256_PATTERN = /^sha256=([0-9a-f]{64})$/iu;

export const verifyGitHubSignature = ({ rawBody, signatureHeader, secret }) => {
  const header = String(signatureHeader ?? "").trim();
  const match = HEX_SHA256_PATTERN.exec(header);
  if (!match || !secret) return false;
  const actual = Buffer.from(match[1], "hex");
  const expected = createHmac("sha256", secret).update(rawBody).digest();
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
};

const decodeBase64UrlJson = (segment) => {
  try {
    return JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
  } catch {
    return null;
  }
};

export const createJwksCache = () => ({
  keys: [],
  fetchedAtMs: 0,
  lastForcedRefreshMs: 0,
});

const fetchJwks = async ({ fetchImpl, jwksUrl, jwksCache, nowMs, forceRefresh }) => {
  if (!forceRefresh && jwksCache.keys.length > 0 && nowMs - jwksCache.fetchedAtMs < JWKS_TTL_MS) {
    return jwksCache.keys;
  }
  if (
    forceRefresh &&
    jwksCache.keys.length > 0 &&
    nowMs - jwksCache.lastForcedRefreshMs < JWKS_MIN_REFRESH_INTERVAL_MS
  ) {
    return jwksCache.keys;
  }
  if (forceRefresh) {
    jwksCache.lastForcedRefreshMs = nowMs;
  }
  const response = await fetchImpl(jwksUrl, {
    headers: { accept: "application/json" },
  });
  if (!response.ok) {
    throw new Error(`Failed to fetch OIDC JWKS (${response.status})`);
  }
  const payload = await response.json();
  const keys = Array.isArray(payload?.keys) ? payload.keys : [];
  jwksCache.keys = keys;
  jwksCache.fetchedAtMs = nowMs;
  return keys;
};

export const verifyGoogleOidcToken = async ({
  authHeader,
  expectedEmail,
  expectedAudience,
  fetchImpl = fetch,
  jwksUrl = GOOGLE_JWKS_URL,
  jwksCache = createJwksCache(),
  nowMs = Date.now(),
}) => {
  if (!expectedEmail || !expectedAudience) {
    return { ok: false, reason: "reaper_auth_not_configured" };
  }
  const header = String(authHeader ?? "").trim();
  if (!header.startsWith("Bearer ")) {
    return { ok: false, reason: "missing_bearer_token" };
  }
  const token = header.slice("Bearer ".length).trim();
  const parts = token.split(".");
  if (parts.length !== 3) {
    return { ok: false, reason: "malformed_jwt" };
  }
  const [headerSegment, payloadSegment, signatureSegment] = parts;
  const jwtHeader = decodeBase64UrlJson(headerSegment);
  const jwtPayload = decodeBase64UrlJson(payloadSegment);
  if (!jwtHeader || !jwtPayload) {
    return { ok: false, reason: "invalid_jwt_encoding" };
  }
  if (jwtHeader.alg !== "RS256" || !jwtHeader.kid) {
    return { ok: false, reason: "unsupported_jwt_alg" };
  }

  const nowSeconds = Math.floor(nowMs / 1000);
  if (!GOOGLE_ISSUERS.has(jwtPayload.iss)) {
    return { ok: false, reason: "invalid_issuer" };
  }
  if (jwtPayload.aud !== expectedAudience) {
    return { ok: false, reason: "invalid_audience" };
  }
  if (jwtPayload.email !== expectedEmail || jwtPayload.email_verified !== true) {
    return { ok: false, reason: "unauthorized_principal" };
  }
  if (!Number.isFinite(jwtPayload.exp) || jwtPayload.exp <= nowSeconds) {
    return { ok: false, reason: "token_expired" };
  }
  if (Number.isFinite(jwtPayload.iat) && jwtPayload.iat > nowSeconds + 60) {
    return { ok: false, reason: "token_not_yet_valid" };
  }

  let keys = await fetchJwks({ fetchImpl, jwksUrl, jwksCache, nowMs, forceRefresh: false });
  let jwk = keys.find((entry) => entry?.kid === jwtHeader.kid);
  if (!jwk) {
    keys = await fetchJwks({ fetchImpl, jwksUrl, jwksCache, nowMs, forceRefresh: true });
    jwk = keys.find((entry) => entry?.kid === jwtHeader.kid);
  }
  if (!jwk) {
    return { ok: false, reason: "unknown_signing_key" };
  }

  const publicKey = createPublicKey({ key: jwk, format: "jwk" });
  const signingInput = Buffer.from(`${headerSegment}.${payloadSegment}`, "utf8");
  const signature = Buffer.from(signatureSegment, "base64url");
  const valid = verify("RSA-SHA256", signingInput, publicKey, signature);
  if (!valid) {
    return { ok: false, reason: "invalid_signature" };
  }
  return { ok: true, email: jwtPayload.email };
};
