import { ProviderApi } from "../providers/api.ts";
import { jsonKey } from "@usine/core/json-key";
import type { SqliteReader } from "@usine/engine/local-sqlite";
import { ChangeAccess } from "../changes/access.ts";
import { SetupApi } from "../setup/api.ts";
import { permits, InstanceScope, RequestPermissions } from "@usine/core/access";
import { ActingMember, localActor } from "@usine/core/operator";
import { KeptAdministrator } from "@usine/orchestrator/operator";
import { Clock, Context, Effect, Layer, Option, Redacted, Schema } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { Authentication, type Access, type IssuedToken } from "./authentication.ts";
import { GitHubSignIn } from "./github.ts";
import {
  AuthError,
  authFailure,
  ceilingAdmits,
  CredentialId,
  GitHubUserId,
  type InstanceToken,
  Member,
  NO_EXPIRY,
  OperationCeilingChange,
  type OperationId,
  TokenId,
} from "./model.ts";
import {
  AuthApi,
  publicAuthPaths,
  ConsumeLink,
  StartDevice,
  PollDevice,
  AddMember,
  CreateToken,
  TokenScopes,
} from "./api.ts";
import { operationPermissions, publicOperatorPaths } from "../openapi.ts";
import { AuthStore } from "./store.ts";

export interface AuthServices {
  readonly authentication: Authentication["Service"];
  readonly store: AuthStore["Service"];
  readonly github: GitHubSignIn["Service"];
  readonly sqliteReader?: SqliteReader["Service"];
}
/** The operations the request's device token may call; `None` when it has no operation ceiling. */
export const RequestOperations = Context.Reference<Option.Option<ReadonlyArray<OperationId>>>(
  "@usine/server/RequestOperations",
  { defaultValue: Option.none },
);
/** The kind of credential that authenticated the request; `None` outside the auth guard. */
export const RequestCredentialKind = Context.Reference<Option.Option<Access["credential"]>>(
  "@usine/server/RequestCredentialKind",
  { defaultValue: Option.none },
);
/** The member's token that authenticated the request; `None` for other credentials. */
export const RequestToken = Context.Reference<Option.Option<InstanceToken>>(
  "@usine/server/RequestToken",
  { defaultValue: Option.none },
);
/** The member whose credential authenticated the request; `None` for other credentials. */
export const RequestMember = Context.Reference<Option.Option<Member>>(
  "@usine/server/RequestMember",
  { defaultValue: Option.none },
);
/** The credential that authenticated the request; `None` outside the auth guard. */
export const RequestCredential = Context.Reference<Option.Option<CredentialId>>(
  "@usine/server/RequestCredential",
  { defaultValue: Option.none },
);
/** Returns the operation IDs that the published API doesn't have. */
const unknownOperations = (operations: ReadonlyArray<OperationId>) =>
  operations.filter((operation) => !operationPermissions.has(operation));
/** Refuses an operation ID that the published API doesn't have. */
const knownOperations = (operations: ReadonlyArray<OperationId>) => {
  const unknown = unknownOperations(operations);
  return unknown.length === 0
    ? Effect.succeed(operations)
    : Effect.logWarning("Token operations refused: unknown operation IDs", {
        unknown: unknown.join(", "),
      }).pipe(Effect.andThen(authFailure(`Unknown operations: ${unknown.join(", ")}.`, 400)));
};
// The groups whose operations this guard checks; the operator route policy checks the operator group.
const guardedGroups = [AuthApi, SetupApi, ProviderApi];
// Every credential may read its own session and sign itself out.
const ceilingExempt: ReadonlySet<string> = new Set([
  `${AuthApi.identifier}.session`,
  `${AuthApi.identifier}.signOut`,
]);
// The routes that a member whom a personal identity refuses can call.
const refusedRoutes: ReadonlySet<string> = new Set([
  AuthApi.endpoints.session.path,
  AuthApi.endpoints.signOut.path,
]);
const RequestAccess = Context.Reference<Option.Option<Access>>("@usine/server/RequestAccess", {
  defaultValue: Option.none,
});
/** The CSRF token of the request's credential; `None` outside the auth guard. */
export const RequestCsrf = Effect.map(
  RequestAccess,
  Option.map(({ csrf }) => csrf),
);
const accessEffect = Effect.flatMap(RequestAccess, (access) =>
  Effect.fromOption(access, () => authFailure("Sign in to continue.")),
);
const COOKIE = "usine_session";
const STATE_COOKIE = "usine_sign_in_state";
const json = <A>(body: A, status = 200) => HttpServerResponse.jsonUnsafe(body, { status });
const secretOf = (request: HttpServerRequest.HttpServerRequest) =>
  request.headers.authorization?.startsWith("Bearer ") === true
    ? request.headers.authorization.slice(7)
    : (request.cookies[COOKIE] ?? "");
const body = <A, I>(schema: Schema.Codec<A, I>) =>
  HttpServerRequest.schemaBodyJson(schema, { onExcessProperty: "error" }).pipe(
    Effect.mapError(() => authFailure("Invalid request.", 400)),
  );
const sensitive = HttpServerResponse.setHeaders({
  "cache-control": "no-store",
});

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
    HttpServerResponse.setCookieUnsafe("usine_csrf", issued.csrf, {
      secure,
      sameSite: "strict",
      path: "/",
      maxAge: "30 days",
    }),
    HttpServerResponse.setCookieUnsafe(COOKIE, Redacted.value(issued.secret), {
      httpOnly: true,
      secure,
      sameSite: "strict",
      path: "/",
      maxAge: "30 days",
    }),
  );
};

export const authenticatedRoutes = (services: AuthServices) => {
  const { authentication: auth, store, github } = services;
  const secure = auth.origin.startsWith("https:");
  const session = (issued: IssuedToken, response = json({ ok: true })) =>
    withSession(issued, auth.origin, response);
  const member = Effect.flatMap(accessEffect, (access) =>
    Effect.fromOption(access.member, () =>
      authFailure("Complete GitHub sign-in to add the first member.", 409),
    ),
  );
  const endpoints = [
    HttpRouter.route(
      AuthApi.endpoints.health.method,
      AuthApi.endpoints.health.path,
      services.sqliteReader === undefined
        ? json({ ok: true })
        : Effect.map(services.sqliteReader.state, (sqliteReader) =>
            json({ ok: true, sqliteReader }),
          ),
    ),
    HttpRouter.route(
      AuthApi.endpoints.info.method,
      AuthApi.endpoints.info.path,
      Effect.map(auth.githubAvailable, (github) => json({ github })),
    ),
    HttpRouter.route(
      AuthApi.endpoints.session.method,
      AuthApi.endpoints.session.path,
      Effect.gen(function* () {
        const access = yield* accessEffect;
        return json({
          member: Option.getOrNull(access.member),
          csrf: access.csrf,
          permissions: access.permissions,
          ...Option.match(access.operations, {
            onNone: () => ({}),
            onSome: (operations) => ({ operations }),
          }),
          ...Option.match(access.refusal, {
            onNone: () => ({}),
            onSome: (refusal) => ({ refusal }),
          }),
        });
      }),
    ),
    HttpRouter.route(
      AuthApi.endpoints.link.method,
      AuthApi.endpoints.link.path,
      Effect.gen(function* () {
        const access = yield* accessEffect;
        if (access.credential !== "local")
          return yield* authFailure("Run usine sign-in-link on the instance machine.", 403);
        return json({ url: yield* auth.link });
      }),
    ),
    HttpRouter.route(
      AuthApi.endpoints.consumeLink.method,
      AuthApi.endpoints.consumeLink.path,
      Effect.gen(function* () {
        const { token } = yield* body(ConsumeLink);
        const member = yield* auth.consumeLink(token);
        return session(member, json({ ok: true, bootstrap: (yield* store.members).length === 0 }));
      }),
    ),
    HttpRouter.route(
      AuthApi.endpoints.github.method,
      AuthApi.endpoints.github.path,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const access = yield* auth.authenticate(secretOf(request)).pipe(Effect.option);
        const bootstrap = Option.isSome(access) && Option.isNone(access.value.member);
        const result = yield* auth.startWeb(bootstrap);
        return HttpServerResponse.redirect(result.url).pipe(
          HttpServerResponse.setCookieUnsafe(STATE_COOKIE, Redacted.value(result.state), {
            httpOnly: true,
            secure,
            sameSite: "lax",
            path: "/api/auth",
            maxAge: "10 minutes",
          }),
        );
      }),
    ),
    HttpRouter.route(
      AuthApi.endpoints.callback.method,
      AuthApi.endpoints.callback.path,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const params = new URL(request.url, auth.origin).searchParams;
        const state = params.get("state");
        const code = params.get("code");
        if (state === null || code === null || request.cookies[STATE_COOKIE] !== state)
          return yield* authFailure("GitHub sign-in could not be verified. Start sign-in again.");
        const firstSignIn = (yield* store.members).length === 0;
        const member = yield* auth.finishWeb(state, code);
        return session(member, HttpServerResponse.redirect(firstSignIn ? "/setup" : "/")).pipe(
          HttpServerResponse.expireCookieUnsafe(STATE_COOKIE, { path: "/api/auth" }),
        );
      }).pipe(
        Effect.catchTag("AuthError", (error) =>
          Effect.succeed(
            HttpServerResponse.redirect(`/sign-in?error=${encodeURIComponent(error.message)}`),
          ),
        ),
      ),
    ),
    HttpRouter.route(
      AuthApi.endpoints.device.method,
      AuthApi.endpoints.device.path,
      Effect.gen(function* () {
        const { name } = yield* body(StartDevice);
        const started = yield* auth.startDevice(name);
        return json({ ...started, id: Redacted.value(started.id) });
      }),
    ),
    HttpRouter.route(
      AuthApi.endpoints.pollDevice.method,
      AuthApi.endpoints.pollDevice.path,
      Effect.gen(function* () {
        const { id } = yield* body(PollDevice);
        const result = yield* auth.pollDevice(id);
        return Option.match(result, {
          onNone: () => json({ pending: true }),
          onSome: (issued) => json({ token: Redacted.value(issued.secret) }),
        });
      }),
    ),
    HttpRouter.route(
      AuthApi.endpoints.signOut.method,
      AuthApi.endpoints.signOut.path,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        yield* auth.signOut(secretOf(request));
        return json({ ok: true }).pipe(
          HttpServerResponse.expireCookieUnsafe(COOKIE, { path: "/" }),
          HttpServerResponse.expireCookieUnsafe("usine_csrf", { path: "/" }),
        );
      }),
    ),
    HttpRouter.route(
      AuthApi.endpoints.members.method,
      AuthApi.endpoints.members.path,
      store.members.pipe(Effect.map((members) => json(members))),
    ),
    HttpRouter.route(
      AuthApi.endpoints.addMember.method,
      AuthApi.endpoints.addMember.path,
      Effect.gen(function* () {
        const access = yield* accessEffect;
        const actor =
          access.credential === "local"
            ? localActor
            : yield* Effect.map(member, ({ login }) => login);
        const only = yield* auth.soleMember;
        if (Option.isSome(only)) {
          yield* Effect.logWarning(
            "Refused to add a member while the instance acts as a personal identity",
            {
              login: only.value.login,
            },
          );
          return yield* authFailure(
            `Members can't be added while this instance acts on GitHub as ${only.value.login}. Create a GitHub App to add members.`,
            409,
          );
        }
        const { login } = yield* body(AddMember);
        const identity = yield* github.lookup(login);
        yield* store.add(
          Member.make({
            ...identity,
            addedAt: yield* Clock.currentTimeMillis,
            addedBy: actor,
          }),
          false,
        );
        return json({ ok: true });
      }),
    ),
    HttpRouter.route(
      AuthApi.endpoints.removeMember.method,
      AuthApi.endpoints.removeMember.path,
      Effect.gen(function* () {
        const { id } = yield* HttpRouter.params;
        const parsed = yield* Schema.decodeUnknownEffect(
          Schema.FiniteFromString.pipe(Schema.decodeTo(GitHubUserId)),
        )(id).pipe(Effect.mapError(() => authFailure("Invalid member ID.", 400)));
        yield* auth.removeMember(parsed);
        return json({ ok: true });
      }),
    ),
    HttpRouter.route(
      AuthApi.endpoints.tokens.method,
      AuthApi.endpoints.tokens.path,
      Effect.gen(function* () {
        const actor = yield* member;
        const tokens = yield* store.tokens(actor.id);
        return json(
          tokens.map(
            ({ id, name, createdAt, lastUsedAt, kind, scopes, operations, expiresAt }) => ({
              id,
              name,
              createdAt,
              lastUsedAt,
              kind,
              scopes,
              ...Option.match(operations, {
                onNone: () => ({}),
                onSome: (allowed) => {
                  const unknown = unknownOperations(allowed);
                  return unknown.length === 0
                    ? { operations: allowed }
                    : { operations: allowed, unknownOperations: unknown };
                },
              }),
              expiresAt: kind === "device" && expiresAt === NO_EXPIRY ? null : expiresAt,
            }),
          ),
        );
      }),
    ),
    HttpRouter.route(
      AuthApi.endpoints.createToken.method,
      AuthApi.endpoints.createToken.path,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const input = yield* body(CreateToken);
        const issued = yield* auth.createToken(secretOf(request), {
          name: input.name,
          scopes: input.scopes,
          operations: yield* Effect.transposeOption(
            Option.map(Option.fromUndefinedOr(input.operations), knownOperations),
          ),
          expiresAt: Option.fromUndefinedOr(input.expiresAt),
        });
        return json({ token: Redacted.value(issued.secret) });
      }),
    ),
    HttpRouter.route(
      AuthApi.endpoints.setScopes.method,
      AuthApi.endpoints.setScopes.path,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const { id } = yield* HttpRouter.params;
        const tokenId = yield* Schema.decodeUnknownEffect(TokenId)(id).pipe(
          Effect.mapError(() => authFailure("Invalid token ID.", 400)),
        );
        const { scopes, operations } = yield* body(TokenScopes);
        const change =
          operations === undefined
            ? OperationCeilingChange.Keep()
            : operations === null
              ? OperationCeilingChange.Remove()
              : OperationCeilingChange.Replace({ operations: yield* knownOperations(operations) });
        yield* auth.setScopes(secretOf(request), tokenId, scopes, change);
        return json({ ok: true });
      }),
    ),
    HttpRouter.route(
      AuthApi.endpoints.revokeToken.method,
      AuthApi.endpoints.revokeToken.path,
      Effect.gen(function* () {
        const actor = yield* member;
        const { id } = yield* HttpRouter.params;
        const parsed = yield* Schema.decodeUnknownEffect(TokenId)(id).pipe(
          Effect.mapError(() => authFailure("Invalid token ID.", 400)),
        );
        yield* store.revoke(actor.id, parsed);
        return json({ ok: true });
      }),
    ),
  ] satisfies ReadonlyArray<HttpRouter.Route<AuthError>>;
  // A stored ceiling keeps an operation ID that a later release renamed or removed.
  const staleCeilingsLogged = new Set<TokenId>();
  const logStaleCeiling = (access: Access) => {
    if (Option.isNone(access.token) || Option.isNone(access.operations)) return Effect.void;
    const tokenId = access.token.value.id;
    if (staleCeilingsLogged.has(tokenId)) return Effect.void;
    const unknown = unknownOperations(access.operations.value);
    if (unknown.length === 0) return Effect.void;
    staleCeilingsLogged.add(tokenId);
    return Effect.logWarning("Token operation ceiling names operations that don't exist", {
      tokenId,
      unknown: unknown.join(", "),
    });
  };
  const guard = HttpRouter.middleware<{ handles: AuthError }>()((handler) =>
    Effect.gen(function* () {
      const { route } = yield* HttpRouter.RouteContext;
      if (route.method === "GET" && publicOperatorPaths.has(route.path)) {
        yield* Effect.logDebug("Serving public operator API route", { route: route.path });
        return yield* handler;
      }
      const request = yield* HttpServerRequest.HttpServerRequest;
      const access = yield* auth.identify(secretOf(request));
      // A member whom a personal identity refuses reads why and signs out, and nothing else.
      if (Option.isSome(access.refusal) && !refusedRoutes.has(route.path))
        return yield* authFailure(access.refusal.value, 403);
      yield* logStaleCeiling(access);
      const operation = guardedGroups
        .flatMap((group) =>
          Object.values(group.endpoints)
            .filter((endpoint) => endpoint.method === route.method && endpoint.path === route.path)
            .map((endpoint) => `${group.identifier}.${endpoint.identifier}`),
        )
        .at(0);
      const requirement = operation === undefined ? undefined : operationPermissions.get(operation);
      if (
        operation !== undefined &&
        !ceilingExempt.has(operation) &&
        !ceilingAdmits(access.operations, operation)
      ) {
        yield* Effect.logWarning("Operation refused by the token's operation ceiling", {
          operation,
        });
        return yield* authFailure(`This token cannot call ${operation}.`, 403);
      }
      if (
        (access.credential === "turn" || access.credential === "call") &&
        operation !== undefined
      ) {
        yield* Effect.logWarning("Supervisor credential refused outside the operator API", {
          operation,
          credential: access.credential,
        });
        return yield* authFailure("A supervisor turn can call only the operator API.", 403);
      }
      if (requirement === "local" && access.credential !== "local")
        return yield* authFailure("Run usine sign-in-link on the instance machine.", 403);
      if (requirement === "admin" && !permits(access.permissions, "admin", InstanceScope.make()))
        return yield* authFailure("Instance admin access is required.", 403);
      if (
        requirement === "setup" &&
        access.credential !== "bootstrap" &&
        !permits(access.permissions, "admin", InstanceScope.make())
      )
        return yield* authFailure("Instance admin access is required.", 403);
      if (
        access.credential === "bootstrap" &&
        requirement !== "setup" &&
        route.path !== "/api/auth/session" &&
        route.path !== "/api/auth/sign-out"
      )
        return yield* authFailure("Complete setup before using the operator API.", 403);
      if (
        requirement === "tokens" &&
        Option.isSome(access.token) &&
        access.token.value.kind === "device" &&
        !permits(access.permissions, "admin", InstanceScope.make())
      )
        return yield* authFailure("Sign in with a browser session to manage tokens.", 403);
      const sole = yield* auth.soleMember;
      const bearer = request.headers.authorization?.startsWith("Bearer ") === true;
      if (!bearer && request.method !== "GET" && request.headers["x-usine-csrf"] !== access.csrf)
        return yield* authFailure(
          "The session could not verify this request. Refresh the page and try again.",
          403,
        );
      return yield* handler.pipe(
        Effect.provideService(RequestPermissions, access.permissions),
        Effect.provideService(
          KeptAdministrator,
          Option.map(sole, ({ id, login }) => ({
            member: id,
            reason: `This instance acts on GitHub as ${login}, so ${login} keeps instance admin access.`,
          })),
        ),
        Effect.provideService(RequestOperations, access.operations),
        Effect.provideService(
          ChangeAccess,
          auth
            .authenticate(secretOf(request))
            .pipe(
              Effect.flatMap((current) =>
                jsonKey(current.permissions) === jsonKey(access.permissions) &&
                current.operations.pipe(Option.getOrNull, jsonKey) ===
                  access.operations.pipe(Option.getOrNull, jsonKey)
                  ? Effect.void
                  : Effect.fail(authFailure("Permissions changed. Reconnect to continue.", 403)),
              ),
            ),
        ),
        Effect.provideService(RequestAccess, Option.some(access)),
        Effect.provideService(RequestMember, access.member),
        Effect.provideService(RequestToken, access.token),
        Effect.provideService(RequestCredentialKind, Option.some(access.credential)),
        Effect.provideService(
          RequestCredential,
          Option.some(
            CredentialId.make(
              Option.match(access.token, { onNone: () => access.csrf, onSome: ({ id }) => id }),
            ),
          ),
        ),
        Effect.provideService(
          ActingMember,
          access.credential === "local"
            ? Option.some(localActor)
            : Option.map(access.member, ({ login }) => login),
        ),
      );
    }).pipe(
      Effect.catchTag("AuthError", (error) =>
        Effect.logWarning("Authentication request refused", { status: error.status }).pipe(
          Effect.as(json({ error: "AuthenticationError", message: error.message }, error.status)),
        ),
      ),
      Effect.map(sensitive),
    ),
  );
  const publicGuard = HttpRouter.middleware<{ handles: AuthError }>()((handler) =>
    handler.pipe(
      Effect.catchTag("AuthError", (error) =>
        Effect.logWarning("Sign-in request refused", { status: error.status }).pipe(
          Effect.as(json({ error: "AuthenticationError", message: error.message }, error.status)),
        ),
      ),
      Effect.map(sensitive),
    ),
  );
  const routes = Layer.merge(
    HttpRouter.addAll(endpoints.filter((route) => publicAuthPaths.has(route.path))).pipe(
      Layer.provide(publicGuard.layer),
    ),
    HttpRouter.addAll(endpoints.filter((route) => !publicAuthPaths.has(route.path))).pipe(
      Layer.provide(guard.layer),
    ),
  );
  return { endpoints, routes, guard };
};
