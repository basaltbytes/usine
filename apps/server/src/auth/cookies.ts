import { AppOrigin } from "@usine/config/factory";
import { Effect, Redacted, Schema } from "effect";
import { HttpEffect, HttpServerRequest, HttpServerResponse } from "effect/http";
import type { IssuedToken } from "./authentication.ts";

/** The cookie that holds the secret of a browser session. */
export const SESSION_COOKIE = "usine_session";
/** The cookie that holds the CSRF token of a browser session. */
export const CSRF_COOKIE = "usine_csrf";

/** Returns the secret of the request's bearer token, or else of its session cookie. */
export const secretOf = (request: HttpServerRequest.HttpServerRequest) =>
  request.headers.authorization?.startsWith("Bearer ") === true
    ? request.headers.authorization.slice(7)
    : Schema.is(AppOrigin)(request.headers.origin)
      ? ""
      : (request.cookies[SESSION_COOKIE] ?? "");

/**
 * Sets the session and CSRF cookies of `issued` on `response`, which signs the browser in. The
 * cookies are `Secure` when `origin` is an HTTPS origin.
 */
export const withSession = (
  issued: IssuedToken,
  origin: string,
  response: HttpServerResponse.HttpServerResponse,
) => {
  const secure = origin.startsWith("https:");
  return response.pipe(
    HttpServerResponse.setCookieUnsafe(CSRF_COOKIE, issued.csrf, {
      secure,
      sameSite: "strict",
      path: "/",
      maxAge: "30 days",
    }),
    HttpServerResponse.setCookieUnsafe(SESSION_COOKIE, Redacted.value(issued.secret), {
      httpOnly: true,
      secure,
      sameSite: "strict",
      path: "/",
      maxAge: "30 days",
    }),
  );
};

/** Sets cookies on the response of the current request with `set`, when the handler returns. */
export const setCookies = (
  set: (response: HttpServerResponse.HttpServerResponse) => HttpServerResponse.HttpServerResponse,
) => HttpEffect.appendPreResponseHandler((_, response) => Effect.succeed(set(response)));

/** Signs the browser of the current request in with `issued`, when the handler returns. */
export const startSession = (issued: IssuedToken, origin: string) =>
  setCookies((response) => withSession(issued, origin, response));
