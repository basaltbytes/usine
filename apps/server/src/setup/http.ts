import { Effect, Option } from "effect";
import { HttpServerResponse } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";
import { setCookies, startSession } from "../auth/cookies.ts";
import { AppCreationUnverified, SetupUnavailable } from "@usine/api/errors";
import { apiError } from "@usine/api/messages";
import { plainText } from "@usine/core/message";
import { RequestCredentialKind, RequestMember } from "../auth/request.ts";
import { AccountApi } from "@usine/api";
import { Setup } from "./control.ts";

const COOKIE = "usine_app_state";

/**
 * Returns the answer to a GitHub App creation callback: a redirect to `/setup`, with the plain text
 * of the sentence `error` when the creation was refused. Expires the state cookie either way.
 */
export const appCreationRedirect = (error: Option.Option<string>) =>
  HttpServerResponse.redirect(
    Option.match(error, {
      onNone: () => "/setup",
      onSome: (message) => `/setup?error=${encodeURIComponent(plainText(message))}`,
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
  Effect.fromOption(setup, () => apiError(SetupUnavailable, {})),
);

/**
 * Returns the handlers of the setup group. Each answers `setup.unavailable` while the server has no
 * `Setup` service.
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
            return yield* apiError(AppCreationUnverified, {});
          yield* setup.exchange(query.state, query.code);
          return appCreationRedirect(Option.none());
        }).pipe(
          Effect.catch((error) =>
            Effect.logWarning("GitHub App setup callback failed", { code: error.code }).pipe(
              Effect.as(appCreationRedirect(Option.some(error.message))),
            ),
          ),
        ),
      ),
  );
