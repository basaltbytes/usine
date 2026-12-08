import { Effect, Option, Schema } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { RequestCredentialKind, RequestMember, withSession } from "../auth/http.ts";
import { authFailure, type AuthError } from "../auth/model.ts";
import type { Setup } from "./control.ts";
import { SetupApi } from "./api.ts";
import { IdentityRequest, ManifestRequest, RestoreRequest } from "./model.ts";

const COOKIE = "usine_app_state";
const json = HttpServerResponse.jsonUnsafe;
const body = <A, I>(schema: Schema.Codec<A, I>) =>
  HttpServerRequest.schemaBodyJson(schema, { onExcessProperty: "error" }).pipe(
    Effect.mapError(() => authFailure("Invalid setup request.", 400)),
  );

export const setupRoutes = (setup: Setup["Service"], origin: string) => ({
  protected: HttpRouter.addAll([
    HttpRouter.route(
      SetupApi.endpoints.runtime.method,
      SetupApi.endpoints.runtime.path,
      json({ ready: setup.running }),
    ),
    HttpRouter.route(
      SetupApi.endpoints.activate.method,
      SetupApi.endpoints.activate.path,
      Effect.as(setup.activate, json({ ok: true })),
    ),
    HttpRouter.route(
      SetupApi.endpoints.replaceApp.method,
      SetupApi.endpoints.replaceApp.path,
      Effect.as(setup.replaceApp, json({ ok: true })),
    ),
    HttpRouter.route(
      SetupApi.endpoints.status.method,
      SetupApi.endpoints.status.path,
      Effect.map(setup.status, json),
    ),
    HttpRouter.route(
      SetupApi.endpoints.identity.method,
      SetupApi.endpoints.identity.path,
      Effect.gen(function* () {
        const { identity } = yield* body(IdentityRequest);
        const request = yield* HttpServerRequest.HttpServerRequest;
        const credential = yield* RequestCredentialKind;
        const member = yield* RequestMember;
        const { outcome, session } = yield* setup.chooseIdentity(identity, {
          credential,
          member: Option.map(member, ({ id }) => id),
          bearer: request.headers.authorization?.startsWith("Bearer ") === true,
        });
        const response = json(outcome);
        return Option.match(session, {
          onNone: () => response,
          onSome: (issued) => withSession(issued, origin, response),
        });
      }),
    ),
    HttpRouter.route(
      SetupApi.endpoints.manifest.method,
      SetupApi.endpoints.manifest.path,
      Effect.gen(function* () {
        const manifestRequest = yield* body(ManifestRequest);
        const result = yield* setup.begin(manifestRequest);
        return json({ action: result.action, manifest: result.manifest }).pipe(
          HttpServerResponse.setCookieUnsafe(COOKIE, result.state, {
            httpOnly: true,
            secure: new URL(origin).protocol === "https:",
            sameSite: "lax",
            path: "/api/setup",
            maxAge: "10 minutes",
          }),
        );
      }),
    ),
    HttpRouter.route(
      SetupApi.endpoints.restore.method,
      SetupApi.endpoints.restore.path,
      Effect.gen(function* () {
        const { credentials } = yield* body(RestoreRequest);
        yield* setup.restore(credentials);
        return json({ ok: true });
      }),
    ),
  ] satisfies ReadonlyArray<HttpRouter.Route<AuthError>>),
  callback: HttpRouter.add(
    SetupApi.endpoints.callback.method,
    SetupApi.endpoints.callback.path,
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const params = new URL(request.url, origin).searchParams;
      const state = params.get("state");
      const code = params.get("code");
      if (state === null || code === null || request.cookies[COOKIE] !== state)
        return yield* authFailure(
          "App creation could not be verified. Open setup and try again.",
          400,
        );
      yield* setup.exchange(state, code);
      return HttpServerResponse.redirect("/setup");
    }).pipe(
      Effect.catchTag("AuthError", (error) =>
        Effect.logWarning("GitHub App setup callback failed", { status: error.status }).pipe(
          Effect.as(
            HttpServerResponse.redirect(`/setup?error=${encodeURIComponent(error.message)}`),
          ),
        ),
      ),
      Effect.map((response) =>
        response.pipe(
          HttpServerResponse.expireCookieUnsafe(COOKIE, { path: "/api/setup" }),
          HttpServerResponse.setHeaders({
            "cache-control": "no-store",
            "referrer-policy": "no-referrer",
            "x-frame-options": "DENY",
          }),
        ),
      ),
    ),
  ),
});
