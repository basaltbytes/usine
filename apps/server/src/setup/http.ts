import { Effect, Option } from "effect";
import { HttpServerResponse } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";
import { setCookies, startSession } from "../auth/cookies.ts";
import { AppReturnRefused, AppCreationUnverified, SetupUnavailable } from "@usine/api/errors";
import { WebRoutes } from "@usine/api/web";
import { SetupApi } from "@usine/api/setup";
import { DESKTOP_APP_SETUP_RETURN } from "@usine/api/desktop";
import {
  callbackPage,
  escapeHtml,
  expiredPage,
  formPage,
  page,
  validReturn,
} from "../auth/page.ts";
import { apiError, coreMessage } from "@usine/api/messages";
import { plainText } from "@usine/core/message";
import { RequestCredentialKind, RequestMember } from "../auth/request.ts";
import { AccountApi } from "@usine/api";
import { Setup } from "./control.ts";

const COOKIE = "usine_app_state";
const logCallbackFailure = ({ code }: { readonly code: string }) =>
  Effect.logWarning("GitHub App setup callback failed", { code });

/**
 * Returns the browser to setup or shows the result when there is no UI. Expires the state cookie
 * on both success and failure.
 */
export const appCreationRedirect = (uiUrl: Option.Option<string>, error: Option.Option<string>) =>
  callbackPage(
    uiUrl,
    WebRoutes.setup(
      Option.match(error, {
        onNone: () => ({}),
        onSome: (message) => ({ error: plainText(message) }),
      }),
    ),
    Option.match(error, {
      onNone: () => coreMessage("auth.app_created", {}).message,
      onSome: plainText,
    }),
  ).pipe(HttpServerResponse.expireCookieUnsafe(COOKIE, { path: "/api/setup" }));

const setupService = Effect.flatMap(Effect.serviceOption(Setup), (setup) =>
  Effect.fromOption(setup, () => apiError(SetupUnavailable, {})),
);

/**
 * Returns the handlers of the setup group. Each answers `setup.unavailable` while the server has no
 * `Setup` service.
 */
export const setupHandlers = (origin: string, uiUrl: Option.Option<string>) =>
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
          if (
            payload.returnTo !== undefined &&
            !validReturn(payload.returnTo, DESKTOP_APP_SETUP_RETURN)
          )
            return yield* apiError(AppReturnRefused, {});
          const result = yield* setup.begin(payload);
          if (payload.returnTo !== undefined)
            return {
              manifest: result.manifest,
              action: result.action,
              start: `${origin}${SetupApi.endpoints.appStart.path}?state=${result.state}`,
            };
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
      .handle("appStart", ({ query }) =>
        Effect.gen(function* () {
          const setup = yield* setupService;
          const found = yield* setup.prepared(query.state);
          if (Option.isNone(found) || Option.isNone(found.value.returnTo)) {
            yield* Effect.logWarning("GitHub App setup start refused", {
              reason: Option.isNone(found) ? "unknown-or-expired" : "cookie-required",
            });
            return expiredPage();
          }
          const { name, action, manifest } = found.value;
          return formPage(
            "github-app-manifest",
            plainText(coreMessage("auth.app_manifest", { name, origin }).message),
            `<form method="post" action="${escapeHtml(action)}"><input type="hidden" name="manifest" value="${escapeHtml(manifest)}"><button>${escapeHtml(coreMessage("auth.app_create", {}).message)}</button></form>`,
          );
        }),
      )
      .handleRaw("callback", ({ query, request }) =>
        Effect.gen(function* () {
          const setup = yield* setupService;
          const found = yield* setup.prepared(query.state);
          if (Option.isSome(found) && Option.isSome(found.value.returnTo)) {
            const result = yield* setup
              .exchange(query.state, query.code)
              .pipe(Effect.tapError(logCallbackFailure), Effect.result);
            const message =
              result._tag === "Success"
                ? coreMessage("auth.app_created", {}).message
                : plainText(result.failure.message);
            const params =
              result._tag === "Success"
                ? new URLSearchParams({ result: "created" })
                : new URLSearchParams({ result: "failed", error: message });
            return page(message, {
              redirect: { url: `${found.value.returnTo.value}?${params}`, label: found.value.name },
            });
          }
          if (request.cookies[COOKIE] !== query.state)
            return yield* apiError(AppCreationUnverified, {});
          yield* setup.exchange(query.state, query.code);
          return appCreationRedirect(uiUrl, Option.none());
        }).pipe(
          Effect.catch((error) =>
            logCallbackFailure(error).pipe(
              Effect.as(appCreationRedirect(uiUrl, Option.some(error.message))),
            ),
          ),
        ),
      ),
  );
