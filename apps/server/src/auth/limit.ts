import { SignInRateLimited } from "@usine/api/errors";
import { apiError } from "@usine/api/messages";
import { Clock, Effect, Option, Schema } from "effect";
import { HttpServerRequest } from "effect/http";
import type { IpNetwork } from "effect/net";
import { type ClientAddress, clientAddress } from "./client.ts";

interface LimitWindow {
  readonly until: number;
  readonly count: number;
}
const SignInClient = Schema.String.pipe(Schema.brand("SignInClient"));
export type SignInClient = typeof SignInClient.Type;
const MAX_PENDING_SIGN_INS = 64;
const MAX_PENDING_PER_CLIENT = 8;
const LIMIT_WINDOW = 60_000;
const CLIENT_LIMIT = 60;
const INSTANCE_LIMIT = 600;
const clientLimit = {
  "app-request": 120,
  link: CLIENT_LIMIT,
  "invalid-consume-link": CLIENT_LIMIT,
  web: CLIENT_LIMIT,
  "invalid-callback": CLIENT_LIMIT,
  callback: CLIENT_LIMIT,
  device: CLIENT_LIMIT,
  "invalid-device-poll": CLIENT_LIMIT,
  "device-poll": CLIENT_LIMIT,
  manifest: CLIENT_LIMIT,
};
export type SignInEndpoint = keyof typeof clientLimit;

export const pendingSignInLimit = (
  client: SignInClient,
  entries: Iterable<{ readonly client: SignInClient }>,
) => {
  let pending = 0;
  let total = 0;
  for (const entry of entries) {
    total++;
    if (entry.client === client) pending++;
  }
  return pending >= MAX_PENDING_PER_CLIENT || total >= MAX_PENDING_SIGN_INS
    ? Option.some({ client, pending, total })
    : Option.none();
};

export const signInLimiter = (
  trustedProxies: ReadonlyArray<IpNetwork.IpNetwork>,
  prune: (now: number) => void,
) => {
  const clientLimits = new Map<string, LimitWindow>();
  const instanceLimits = new Map<string, LimitWindow>();
  return Effect.fn("Authentication.limit")(function* (endpoint: SignInEndpoint) {
    const now = yield* Clock.currentTimeMillis;
    prune(now);
    for (const windows of [clientLimits, instanceLimits])
      for (const [key, window] of windows) if (window.until <= now) windows.delete(key);
    const request = yield* Effect.serviceOption(HttpServerRequest.HttpServerRequest);
    const resolved = Option.match(request, {
      onNone: (): ClientAddress | { readonly address: string; readonly source: "in-process" } => ({
        address: "in-process",
        source: "in-process",
      }),
      onSome: (current) => clientAddress(current, trustedProxies),
    });
    const client = SignInClient.make(resolved.address);
    const source = resolved.source === "connection" ? resolved.reason : resolved.source;
    yield* Effect.annotateCurrentSpan({ endpoint, client, source });
    if (resolved.source === "connection" && resolved.forwardedFor !== undefined) {
      const forwardedFor = resolved.forwardedFor.slice(0, 200);
      if (resolved.reason === "unreadable-forwarded-entry")
        yield* Effect.logWarning(
          "A trusted proxy sent an X-Forwarded-For entry that isn't an IP address; counting sign-in requests against the proxy",
          { endpoint, client, forwardedFor },
        );
      else if (resolved.reason === "untrusted-peer")
        yield* Effect.logInfo(
          "Ignored X-Forwarded-For from a peer outside auth.trusted_proxies; counting sign-in requests against the peer",
          { endpoint, client, forwardedFor },
        );
    }
    const clientKey = `${endpoint} ${client}`;
    const clientWindow = clientLimits.get(clientKey) ?? { until: now + LIMIT_WINDOW, count: 0 };
    if (clientWindow.count >= clientLimit[endpoint]) {
      yield* Effect.logWarning("Sign-in rate limit reached for a client", {
        endpoint,
        client,
        source,
      });
      return yield* apiError(SignInRateLimited, {});
    }
    const instanceWindow = instanceLimits.get(endpoint) ?? {
      until: now + LIMIT_WINDOW,
      count: 0,
    };
    if (instanceWindow.count >= INSTANCE_LIMIT) {
      yield* Effect.logWarning("Instance-wide sign-in rate limit reached", {
        endpoint,
        client,
        source,
      });
      return yield* apiError(SignInRateLimited, {});
    }
    clientLimits.set(clientKey, { ...clientWindow, count: clientWindow.count + 1 });
    instanceLimits.set(endpoint, { ...instanceWindow, count: instanceWindow.count + 1 });
    return client;
  });
};
