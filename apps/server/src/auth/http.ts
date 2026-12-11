import { jsonKey } from "@usine/core/json-key";
import type { SqliteReader } from "@usine/engine/local-sqlite";
import { ChangeAccess, PermissionsChanged } from "../changes/access.ts";
import { grantableScopes, instanceCan } from "./session-can.ts";
import { CurrentInstance } from "@usine/orchestrator/current-instance";
import { appCreationRedirect, setupHandlers, UNVERIFIED_APP_CREATION } from "../setup/http.ts";
import { providerHandlers } from "../providers/http.ts";
import { AccountApi } from "@usine/api";
import { AuthApi, AuthenticationError, AuthenticationHttpPolicy } from "@usine/api/auth";
import { ProviderApi } from "@usine/api/providers";
import { SetupApi } from "@usine/api/setup";
import { CrossSiteRequest, Unauthenticated } from "@usine/api/errors";
import { apiError } from "@usine/api/messages";
import { OperatorApi } from "@usine/api/operator";
import { permits, InstanceScope, RequestPermissions } from "@usine/core/access";
import { ActingMember, localActor } from "@usine/core/operator";
import { KeptAdministrator } from "@usine/orchestrator/operator";
import { NodeHttpServer } from "@effect/platform-node";
import { Clock, Effect, Layer, Option, Redacted, Schema } from "effect";
import { Headers, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { HttpApiBuilder, HttpApiError } from "effect/http-api";
import type { Access, Authentication } from "./authentication.ts";
import type { GitHubSignIn } from "./github.ts";
import {
  AuthError,
  authFailure,
  ceilingAdmits,
  CredentialId,
  Member,
  NO_EXPIRY,
  OperationCeilingChange,
  type OperationId,
  type TokenId,
} from "./model.ts";
import { publicAuthPaths } from "./permissions.ts";
import { operationPermissions, publicOperatorPaths } from "../openapi.ts";
import type { AuthStore } from "./store.ts";
import {
  CSRF_COOKIE,
  SESSION_COOKIE,
  secretOf,
  setCookies,
  startSession,
  withSession,
} from "./cookies.ts";
import {
  RequestAccess,
  RequestCredential,
  RequestCredentialKind,
  RequestMember,
  RequestOperations,
  RequestToken,
} from "./request.ts";

export interface AuthServices {
  readonly authentication: Authentication["Service"];
  readonly store: AuthStore["Service"];
  readonly github: GitHubSignIn["Service"];
  readonly sqliteReader?: SqliteReader["Service"];
}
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
// The routes of the operator API, which answer a refusal with an API error code.
const operatorRoutes: ReadonlySet<string> = new Set(
  Object.values(OperatorApi.groups).flatMap((group) =>
    Object.values(group.endpoints).map(({ method, path }) => `${method} ${path}`),
  ),
);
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
/**
 * Checks a change stream's credential again: one that may no longer read changes loses its
 * stream, and another change of its grants or ceiling resets the stream, so the client reads its
 * new can entries.
 */
const streamAccess = (
  opened: Access,
  current: Access,
): Effect.Effect<void, AuthError | PermissionsChanged> => {
  if (!ceilingAdmits(current.operations, "operator.changes"))
    return Effect.fail(authFailure("Permissions changed. Reconnect to continue.", 403));
  const unchanged =
    jsonKey(current.permissions) === jsonKey(opened.permissions) &&
    current.operations.pipe(Option.getOrNull, jsonKey) ===
      opened.operations.pipe(Option.getOrNull, jsonKey);
  return unchanged ? Effect.void : Effect.fail(PermissionsChanged.make({}));
};
const accessEffect = Effect.flatMap(RequestAccess, (access) =>
  Effect.fromOption(access, () => authFailure("Sign in to continue.")),
);
/** The configured projects' IDs; none before the instance runs, as in setup. */
const configuredProjects = Effect.flatMap(Effect.serviceOption(CurrentInstance), (instances) =>
  Option.match(instances, {
    onNone: () => Effect.succeed([]),
    onSome: ({ get }) => Effect.map(get, ({ config }) => config.projects.map(({ id }) => id)),
  }),
);
const STATE_COOKIE = "usine_sign_in_state";
const UNVERIFIED_SIGN_IN = "GitHub sign-in could not be verified. Start sign-in again.";
const sensitive = HttpServerResponse.setHeaders({
  "cache-control": "no-store",
});
const acknowledged = { ok: true } as const;

/** Answers `error` with its status and an `AuthenticationError` body. */
const refusal = (error: AuthError) =>
  HttpServerResponse.schemaJson(AuthenticationError)(
    AuthenticationError.make({ error: "AuthenticationError", message: error.message }),
    { status: error.status },
  ).pipe(Effect.orDie);

/** Answers the API error `error` of the class `type` with its status. */
const apiErrorResponse = <A, I>(type: Schema.Codec<A, I> & { readonly status: number }, error: A) =>
  HttpServerResponse.schemaJson(type)(error, { status: type.status }).pipe(Effect.orDie);

/**
 * Answers `error` on `route`: an operator API route answers a missing credential with
 * `auth.unauthenticated`; any other route, and the other refusals, with an `AuthenticationError`.
 */
const routeRefusal = (
  error: AuthError,
  route: { readonly method: string; readonly path: string },
) =>
  error.status === 401 && operatorRoutes.has(`${route.method} ${route.path}`)
    ? apiErrorResponse(Unauthenticated, apiError(Unauthenticated, {}))
    : refusal(error);

/** Redirects a refused GitHub sign-in to the sign-in page, which shows `message`. */
const signInRefused = (message: string) =>
  HttpServerResponse.redirect(`/sign-in?error=${encodeURIComponent(message)}`);

// The message of a request whose body doesn't decode, by group.
const invalidBody: ReadonlyMap<string, string> = new Map([
  [AuthApi.identifier, "Invalid request."],
  [SetupApi.identifier, "Invalid setup request."],
  [ProviderApi.identifier, "Invalid provider connection request."],
]);
// The message of a request whose path parameters don't decode, by operation.
const invalidParams: ReadonlyMap<string, string> = new Map([
  [`${AuthApi.identifier}.removeMember`, "Invalid member ID."],
  [`${AuthApi.identifier}.setScopes`, "Invalid token ID."],
  [`${AuthApi.identifier}.revokeToken`, "Invalid token ID."],
]);

/** Answers a request to `operation` of `group` whose parameters, query, or body don't decode. */
const undecodedRequest = (group: string, operation: string, part: string) => {
  if (operation === `${AuthApi.identifier}.callback`)
    return Effect.succeed(signInRefused(UNVERIFIED_SIGN_IN));
  if (operation === `${SetupApi.identifier}.callback`)
    return Effect.succeed(Option.some(UNVERIFIED_APP_CREATION).pipe(appCreationRedirect));
  const message =
    (part === "Params" ? invalidParams.get(operation) : invalidBody.get(group)) ??
    "Invalid request.";
  return refusal(authFailure(message, 400));
};

/**
 * Implements `AuthenticationHttpPolicy`: reads every request body as JSON, whatever its content
 * type, logs each refusal, and answers a request that doesn't decode.
 */
const policy = Layer.succeed(AuthenticationHttpPolicy)((handler, { endpoint, group }) =>
  Effect.gen(function* () {
    const operation = `${group.identifier}.${endpoint.identifier}`;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const decoded =
      endpoint.payload.size === 0
        ? handler
        : handler.pipe(
            Effect.provideService(
              HttpServerRequest.HttpServerRequest,
              request.modify({
                headers: Headers.set(request.headers, "content-type", "application/json"),
              }),
            ),
          );
    return yield* decoded.pipe(
      Effect.tapError((error) =>
        Schema.is(AuthError)(error)
          ? Effect.logWarning(
              publicAuthPaths.has(endpoint.path)
                ? "Sign-in request refused"
                : "Authentication request refused",
              { operation, status: error.status },
            )
          : Effect.void,
      ),
      Effect.catchIf(
        (error): error is typeof error & HttpApiError.HttpApiSchemaError =>
          HttpApiError.HttpApiSchemaError.is(error) &&
          error.kind !== "Body" &&
          error.kind !== "ResponseHeaders",
        (error) =>
          Effect.logWarning("Request refused because it doesn't decode", {
            operation,
            part: error.kind,
          }).pipe(Effect.andThen(undecodedRequest(group.identifier, operation, error.kind))),
      ),
    );
  }),
);

/** Returns the handlers of the sign-in and member group. */
const authHandlers = (services: AuthServices) => {
  const { authentication: auth, store, github } = services;
  const secure = auth.origin.startsWith("https:");
  const member = Effect.flatMap(accessEffect, (access) =>
    Effect.fromOption(access.member, () =>
      authFailure("Complete GitHub sign-in to add the first member.", 409),
    ),
  );
  return HttpApiBuilder.group(AccountApi, "authentication", (routes) =>
    routes
      .handle("health", () =>
        services.sqliteReader === undefined
          ? Effect.succeed(acknowledged)
          : Effect.map(services.sqliteReader.state, (sqliteReader) => ({
              ok: true as const,
              sqliteReader,
            })),
      )
      .handle("info", () =>
        Effect.map(auth.githubAvailable, (available) => ({ github: available })),
      )
      .handle("session", () =>
        Effect.map(Effect.all([accessEffect, configuredProjects]), ([access, projects]) => ({
          member: Option.getOrNull(access.member),
          csrf: access.csrf,
          permissions: access.permissions,
          can: instanceCan(access),
          grantable: grantableScopes(access, projects),
          ...Option.match(access.operations, {
            onNone: () => ({}),
            onSome: (operations) => ({ operations }),
          }),
          ...Option.match(access.refusal, {
            onNone: () => ({}),
            onSome: (refusal) => ({ refusal }),
          }),
        })),
      )
      .handle("link", () =>
        Effect.gen(function* () {
          const access = yield* accessEffect;
          if (access.credential !== "local")
            return yield* authFailure("Run usine sign-in-link on the instance machine.", 403);
          return { url: yield* auth.link };
        }),
      )
      .handle("consumeLink", ({ payload }) =>
        Effect.gen(function* () {
          const issued = yield* auth.consumeLink(payload.token);
          const bootstrap = (yield* store.members).length === 0;
          yield* startSession(issued, auth.origin);
          return { ok: true as const, bootstrap };
        }),
      )
      .handleRaw("github", ({ request }) =>
        Effect.gen(function* () {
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
      )
      .handleRaw("callback", ({ query, request }) =>
        Effect.gen(function* () {
          if (request.cookies[STATE_COOKIE] !== query.state)
            return yield* authFailure(UNVERIFIED_SIGN_IN);
          const firstSignIn = (yield* store.members).length === 0;
          const issued = yield* auth.finishWeb(query.state, query.code);
          return HttpServerResponse.redirect(firstSignIn ? "/setup" : "/").pipe(
            (response) => withSession(issued, auth.origin, response),
            HttpServerResponse.expireCookieUnsafe(STATE_COOKIE, { path: "/api/auth" }),
          );
        }).pipe(
          Effect.catchTag("AuthError", (error) =>
            Effect.logWarning("GitHub sign-in refused", { status: error.status }).pipe(
              Effect.as(signInRefused(error.message)),
            ),
          ),
        ),
      )
      .handle("device", ({ payload }) =>
        Effect.map(auth.startDevice(payload.name), (started) => ({
          ...started,
          id: Redacted.value(started.id),
        })),
      )
      .handle("pollDevice", ({ payload }) =>
        Effect.map(auth.pollDevice(payload.id), (result) =>
          Option.match(result, {
            onNone: () => ({ pending: true as const }),
            onSome: (issued) => ({ token: Redacted.value(issued.secret) }),
          }),
        ),
      )
      .handle("signOut", ({ request }) =>
        Effect.gen(function* () {
          yield* auth.signOut(secretOf(request));
          yield* setCookies((response) =>
            response.pipe(
              HttpServerResponse.expireCookieUnsafe(SESSION_COOKIE, { path: "/" }),
              HttpServerResponse.expireCookieUnsafe(CSRF_COOKIE, { path: "/" }),
            ),
          );
          return acknowledged;
        }),
      )
      .handle("members", () => store.members)
      .handle("addMember", ({ payload }) =>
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
              { login: only.value.login },
            );
            return yield* authFailure(
              `Members can't be added while this instance acts on GitHub as ${only.value.login}. Create a GitHub App to add members.`,
              409,
            );
          }
          const identity = yield* github.lookup(payload.login);
          yield* store.add(
            Member.make({
              ...identity,
              addedAt: yield* Clock.currentTimeMillis,
              addedBy: actor,
            }),
            false,
          );
          return acknowledged;
        }),
      )
      .handle("removeMember", ({ params }) => Effect.as(auth.removeMember(params.id), acknowledged))
      .handle("tokens", () =>
        Effect.gen(function* () {
          const actor = yield* member;
          const tokens = yield* store.tokens(actor.id);
          return tokens.map(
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
          );
        }),
      )
      .handle("createToken", ({ payload, request }) =>
        Effect.gen(function* () {
          const issued = yield* auth.createToken(secretOf(request), {
            name: payload.name,
            scopes: payload.scopes,
            operations: yield* Effect.transposeOption(
              Option.map(Option.fromUndefinedOr(payload.operations), knownOperations),
            ),
            expiresAt: Option.fromUndefinedOr(payload.expiresAt),
          });
          return { token: Redacted.value(issued.secret) };
        }),
      )
      .handle("setScopes", ({ params, payload, request }) =>
        Effect.gen(function* () {
          const { scopes, operations } = payload;
          const change =
            operations === undefined
              ? OperationCeilingChange.Keep()
              : operations === null
                ? OperationCeilingChange.Remove()
                : OperationCeilingChange.Replace({
                    operations: yield* knownOperations(operations),
                  });
          yield* auth.setScopes(secretOf(request), params.id, scopes, change);
          return acknowledged;
        }),
      )
      .handle("revokeToken", ({ params }) =>
        Effect.gen(function* () {
          const actor = yield* member;
          yield* store.revoke(actor.id, params.id);
          return acknowledged;
        }),
      ),
  );
};

/**
 * Returns the sign-in, setup, and provider connection routes, and the guard that authenticates
 * every route of the instance API. The setup and provider handlers use the `Setup` and
 * `ProviderLogins` services of the request.
 */
export const authenticatedRoutes = (services: AuthServices) => {
  const { authentication: auth } = services;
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
      // The public sign-in routes authenticate nothing; their handlers check what they receive.
      if (publicAuthPaths.has(route.path)) return yield* handler;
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
      if (
        !bearer &&
        request.method !== "GET" &&
        request.headers["x-usine-csrf"] !== access.csrf &&
        operatorRoutes.has(`${route.method} ${route.path}`)
      ) {
        yield* Effect.logWarning("Session write refused without its CSRF token");
        return yield* apiErrorResponse(
          CrossSiteRequest,
          apiError(CrossSiteRequest, { reason: "csrf" }),
        );
      }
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
            .pipe(Effect.flatMap((current) => streamAccess(access, current))),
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
          Effect.andThen(HttpRouter.RouteContext),
          Effect.flatMap(({ route }) => routeRefusal(error, route)),
        ),
      ),
      Effect.map(sensitive),
    ),
  );
  const routes = HttpApiBuilder.layer(AccountApi).pipe(
    Layer.provide(authHandlers(services)),
    Layer.provide(setupHandlers(auth.origin)),
    Layer.provide(providerHandlers),
    Layer.provide(policy),
    Layer.provide(NodeHttpServer.layerHttpServices),
    Layer.provide(guard.layer),
  );
  return { routes, guard };
};
