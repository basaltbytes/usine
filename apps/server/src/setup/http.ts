import { Effect, Option } from "effect";
import { HttpServerResponse } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";
import { setCookies, startSession } from "../auth/cookies.ts";
import { authFailure } from "../auth/model.ts";
import { RequestCredentialKind, RequestMember } from "../auth/request.ts";
import { AccountApi } from "../openapi.ts";
import { Setup } from "./control.ts";

const COOKIE = "usine_app_state";

/** The message of a GitHub App creation callback that doesn't match the browser's state. */
export const UNVERIFIED_APP_CREATION =
  "App creation could not be verified. Open setup and try again.";

/**
 * Returns the answer to a GitHub App creation callback: a redirect to `/setup`, with `error` when
 * the creation was refused. Expires the state cookie either way.
 */
export const appCreationRedirect = (error: Option.Option<string>) =>
  HttpServerResponse.redirect(
    Option.match(error, {
      onNone: () => "/setup",
      onSome: (message) => `/setup?error=${encodeURIComponent(message)}`,
    }),
  ).pipe(
    HttpServerResponse.expireCookieUnsafe(COOKIE, { path: "/api/setup" }),
    HttpServerResponse.setHeaders({
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-frame-options": "DENY",
    }),
  );

const setupService = Effect.flatMap(Effect.serviceOption(Setup), (setup) =>
  Effect.fromOption(setup, () => authFailure("Setup is unavailable. Restart usine.", 503)),
);

/**
 * Returns the handlers of the setup group. Each answers HTTP 503 while the server has no `Setup`
 * service.
 */
export const setupHandlers = (origin: string) =>
  HttpApiBuilder.group(AccountApi, "setup", (routes) =>
    routes
      .handle("runtime", () => Effect.map(setupService, (setup) => ({ ready: setup.running })))
      .handle("activate", () =>
        Effect.flatMap(setupService, (setup) => Effect.as(setup.activate, { ok: true as const })),
      )
      .handle("replaceApp", () =>
        Effect.flatMap(setupService, (setup) => Effect.as(setup.replaceApp, { ok: true as const })),
      )
      .handle("status", () => Effect.flatMap(setupService, (setup) => setup.status))
      .handle("identity", ({ payload, request }) =>
        Effect.gen(function* () {
          const setup = yield* setupService;
          const credential = yield* RequestCredentialKind;
          const member = yield* RequestMember;
          const { outcome, session } = yield* setup.chooseIdentity(payload.identity, {
            credential,
            member: Option.map(member, ({ id }) => id),
            bearer: request.headers.authorization?.startsWith("Bearer ") === true,
          });
          if (Option.isSome(session)) yield* startSession(session.value, origin);
          return outcome;
        }),
      )
      .handle("manifest", ({ payload }) =>
        Effect.gen(function* () {
          const setup = yield* setupService;
          const result = yield* setup.begin(payload);
          yield* setCookies(
            HttpServerResponse.setCookieUnsafe(COOKIE, result.state, {
              httpOnly: true,
              secure: new URL(origin).protocol === "https:",
              sameSite: "lax",
              path: "/api/setup",
              maxAge: "10 minutes",
            }),
          );
          return { action: result.action, manifest: result.manifest };
        }),
      )
      .handle("restore", ({ payload }) =>
        Effect.gen(function* () {
          const setup = yield* setupService;
          yield* setup.restore(payload.credentials);
          return { ok: true as const };
        }),
      )
      .handleRaw("callback", ({ query, request }) =>
        Effect.gen(function* () {
          const setup = yield* setupService;
          if (request.cookies[COOKIE] !== query.state)
            return yield* authFailure(UNVERIFIED_APP_CREATION, 400);
          yield* setup.exchange(query.state, query.code);
          return appCreationRedirect(Option.none());
        }).pipe(
          Effect.catchTag("AuthError", (error) =>
            Effect.logWarning("GitHub App setup callback failed", { status: error.status }).pipe(
              Effect.as(appCreationRedirect(Option.some(error.message))),
            ),
          ),
        ),
      ),
  );
