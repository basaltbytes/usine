import type { Authentication } from "./auth/authentication.ts";
import { AppOrigin } from "@usine/config/factory";
import { ApiVersionHeader } from "@usine/api/versions";
import { DESKTOP_APP_ORIGIN } from "@usine/api/desktop";
import { CrossSiteRequest } from "@usine/api/errors";
import { apiError } from "@usine/api/messages";
import { Effect, Option, Schema } from "effect";
import { HttpEffect, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

const METHODS = ["GET", "POST", "PUT", "DELETE"];
const REQUEST_HEADERS = [
  "authorization",
  "content-type",
  "x-usine-csrf",
  "if-none-match",
  "last-event-id",
  ApiVersionHeader,
];
const SECURITY_HEADERS = {
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
  "x-frame-options": "DENY",
};

type Origins = Pick<Authentication["Service"], "origin" | "uiUrl" | "origins">;

export const allowedOrigins = ({ origin, uiUrl, origins }: Origins) => [
  origin,
  ...Option.toArray(uiUrl),
  ...origins,
];

export const securityMiddleware = (options: Origins) => {
  const origins = new Set<string>([...allowedOrigins(options), DESKTOP_APP_ORIGIN]);
  const headers = options.origin.startsWith("https:")
    ? { ...SECURITY_HEADERS, "strict-transport-security": "max-age=31536000" }
    : SECURITY_HEADERS;
  return HttpRouter.middleware(
    (handler) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const origin = request.headers.origin;
        const allowed = origin !== undefined && origins.has(origin);
        const preflight = request.method === "OPTIONS" && origin !== undefined;
        yield* HttpEffect.appendPreResponseHandler((_, response) => {
          const vary = [response.headers.vary, "Origin"];
          if (preflight)
            vary.push("Access-Control-Request-Method", "Access-Control-Request-Headers");
          const secured = HttpServerResponse.setHeaders(response, {
            ...headers,
            "content-security-policy":
              response.headers["content-security-policy"] ?? headers["content-security-policy"],
            "referrer-policy": response.headers["referrer-policy"] ?? headers["referrer-policy"],
            vary: vary.filter((value) => value !== undefined).join(", "),
          });
          return Effect.succeed(
            allowed
              ? HttpServerResponse.setHeaders(secured, {
                  "access-control-allow-origin": origin,
                  "access-control-allow-credentials": Schema.is(AppOrigin)(origin)
                    ? undefined
                    : "true",
                  "access-control-expose-headers": `etag, retry-after, ${ApiVersionHeader}`,
                })
              : secured,
          );
        });
        const refuse = Effect.fn("Http.refuseOrigin")(function* (
          reason: CrossSiteRequest["data"]["reason"],
        ) {
          yield* Effect.logWarning("Browser request refused", { reason, method: request.method });
          return yield* HttpServerResponse.schemaJson(CrossSiteRequest)(
            apiError(CrossSiteRequest, { reason }),
            { status: CrossSiteRequest.status },
          ).pipe(Effect.orDie);
        });
        if (origin !== undefined && !allowed) return yield* refuse("origin");
        if (preflight) {
          const method = request.headers["access-control-request-method"] ?? "";
          const requestedHeaders = request.headers["access-control-request-headers"];
          if (!METHODS.includes(method)) return yield* refuse("method");
          if (
            requestedHeaders !== undefined &&
            !requestedHeaders
              .split(",")
              .every((header) => REQUEST_HEADERS.includes(header.trim().toLowerCase()))
          )
            return yield* refuse("headers");
          yield* Effect.logDebug("Browser preflight accepted", { method });
          return HttpServerResponse.empty({
            status: 204,
            headers: {
              "access-control-allow-methods": METHODS.join(", "),
              "access-control-allow-headers": REQUEST_HEADERS.join(", "),
            },
          });
        }
        return yield* handler;
      }),
    { global: true },
  );
};
