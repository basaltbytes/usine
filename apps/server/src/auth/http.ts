import { WebRoutes } from "@usine/api/web";
import { appSignIn, authorizePath } from "./app.ts";
import { page, callbackPage, expiredPage } from "./page.ts";
import { jsonKey } from "@usine/core/json-key";
import type { SqliteReader } from "@usine/engine/local-sqlite";
import { ChangeAccess, PermissionsChanged } from "../changes/access.ts";
import { grantableScopes, instanceCan } from "./session-can.ts";
import { CurrentInstance } from "@usine/orchestrator/current-instance";
import { appCreationRedirect, setupHandlers } from "../setup/http.ts";
import { providerHandlers } from "../providers/http.ts";
import { AccountApi } from "@usine/api";
import { AuthApi, AuthenticationHttpPolicy } from "@usine/api/auth";
import { ProviderApi } from "@usine/api/providers";
import { SetupApi } from "@usine/api/setup";
import {
  AccessDenied,
  AppCreationUnverified,
  CrossSiteRequest,
  PersonalIdentityMembers,
  PersonalIdentityOnly,
  PostingCredentialRevoked,
  type RequestInvalid,
  SignInUnverified,
  StoreFailed,
  Unauthenticated,
  UnknownOperations,
} from "@usine/api/errors";
import { plainText } from "@usine/core/message";
import { apiError, coreMessage } from "@usine/api/messages";
import { OperatorApi } from "@usine/api/operator";
import { permits, InstanceScope, RequestPermissions } from "@usine/core/access";
import { RuleSaver } from "@usine/config/configuration";
import { PostedWithSession, PostedWithToken, TurnMember } from "@usine/core/conversation";
import { ActingMember, localActor } from "@usine/core/operator";
import { KeptAdministrator } from "@usine/orchestrator/operator";
import { NodeHttpServer } from "@effect/platform-node";
import { Clock, Effect, Layer, Option, Predicate, Redacted, Schema } from "effect";
import { Headers, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { HttpApiBuilder, HttpApiError } from "effect/http-api";
import type { Access, Authentication } from "./authentication.ts";
import type { DeclaredPluginOperations } from "./tokens/tokens.ts";
import { loadedOperations, PluginOperations } from "@usine/orchestrator/plugins/operations";
import type { GitHubSignIn } from "./github.ts";
import {
  ceilingAdmits,
  CredentialId,
  Member,
  NO_EXPIRY,
  OperationCeilingChange,
  type OperationId,
  PluginOperationsChange,
  type TokenId,
} from "./model.ts";
import { operationPermissions, publicAuthPaths, publicOperatorPaths } from "@usine/api/permissions";
import { isRequestDecodingError, requestInvalid } from "../operator/failure.ts";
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
  RequestPluginOperations,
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
      }).pipe(
        Effect.andThen(
          apiError(UnknownOperations, { operations: unknown.join(", "), count: unknown.length }),
        ),
      );
};
// The groups whose operations this guard checks; the operator route policy checks the operator group.
const guardedGroups = [AuthApi, SetupApi, ProviderApi];
// The operation ID of each route of the operator API and of the guarded groups, by method and path.
const routeOperations: ReadonlyMap<string, string> = new Map(
  [...Object.values(OperatorApi.groups), ...guardedGroups].flatMap((group) =>
    Object.values(group.endpoints).map(
      ({ identifier, method, path }) =>
        [`${method} ${path}`, `${group.identifier}.${identifier}`] as const,
    ),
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
): Effect.Effect<void, AccessDenied | PermissionsChanged> => {
  if (!ceilingAdmits(current.operations, "operator.changes"))
    return Effect.fail(
      apiError(AccessDenied, {
        reason: "token_ceiling",
        permission: "read",
        operation: "operator.changes",
        scope: "any",
        project: "",
      }),
    );
  const unchanged =
    jsonKey(current.permissions) === jsonKey(opened.permissions) &&
    current.operations.pipe(Option.getOrNull, jsonKey) ===
      opened.operations.pipe(Option.getOrNull, jsonKey) &&
    current.pluginOperations.pipe(Option.getOrNull, jsonKey) ===
      opened.pluginOperations.pipe(Option.getOrNull, jsonKey);
  return unchanged ? Effect.void : Effect.fail(PermissionsChanged.make({}));
};
const accessEffect = Effect.flatMap(RequestAccess, (access) =>
  Effect.fromOption(access, () => apiError(Unauthenticated, {})),
);
/** Returns the member of the request, and refuses `operation` to a credential without one. */
const memberOf = (operation: keyof typeof AuthApi.endpoints) =>
  Effect.flatMap(accessEffect, (access) =>
    Effect.fromOption(access.member, () =>
      apiError(AccessDenied, {
        reason: "member_required",
        permission: "read",
        operation: `${AuthApi.identifier}.${operation}`,
        scope: "any",
        project: "",
      }),
    ),
  );
/**
 * The permission of each operation that a loaded plugin declares, which a token can list; none
 * without plugins, as in setup.
 */
const declaredPluginOperations: Effect.Effect<DeclaredPluginOperations> = Effect.map(
  Effect.serviceOption(PluginOperations),
  (operations) =>
    new Map(
      [...loadedOperations(operations).values()].map(({ descriptor }) => [
        descriptor.name,
        descriptor.permission,
      ]),
    ),
);
/** The configured projects' IDs; none before the instance runs, as in setup. */
const configuredProjects = Effect.flatMap(Effect.serviceOption(CurrentInstance), (instances) =>
  Option.match(instances, {
    onNone: () => Effect.succeed([]),
    onSome: ({ get }) => Effect.map(get, ({ config }) => config.projects.map(({ id }) => id)),
  }),
);
const STATE_COOKIE = "usine_sign_in_state";
const sensitive = HttpServerResponse.setHeaders({
  "cache-control": "no-store",
});
const acknowledged = { ok: true } as const;

/** The refusals of the guard, which it answers before any handler runs. */
const guardRefusals = [
  Unauthenticated,
  AccessDenied,
  CrossSiteRequest,
  StoreFailed,
  PersonalIdentityOnly,
  PostingCredentialRevoked,
] as const;
const GuardRefusal = Schema.Union(guardRefusals);
type GuardRefusal = typeof GuardRefusal.Type;

/** Answers the guard's refusal `error` with its status and its code, data, and sentence. */
const refusalResponse = (error: GuardRefusal) =>
  HttpServerResponse.schemaJson(GuardRefusal)(error, {
    status: guardRefusals.find(({ code }) => code === error.code)?.status ?? 500,
  }).pipe(Effect.orDie);

/** Redirects a refused GitHub sign-in to the sign-in page, which shows `message`. */
const signInRefused = (uiUrl: Option.Option<string>, message: string) =>
  callbackPage(uiUrl, WebRoutes.signIn({ error: plainText(message) }), plainText(message));

/**
 * Answers a request to `operation` whose parameters, query, or body don't decode: a GitHub
 * callback with the redirect of a refused callback, and any other request with `request.invalid`.
 */
const undecodedRequest = (
  uiUrl: Option.Option<string>,
  operation: string,
  invalid: RequestInvalid,
): Effect.Effect<HttpServerResponse.HttpServerResponse, RequestInvalid> => {
  if (operation === `${AuthApi.identifier}.callback`)
    return Effect.succeed(signInRefused(uiUrl, apiError(SignInUnverified, {}).message));
  if (operation === `${SetupApi.identifier}.callback`)
    return Effect.succeed(
      appCreationRedirect(uiUrl, Option.some(apiError(AppCreationUnverified, {}).message)),
    );
  return Effect.fail(invalid);
};

/**
 * Reads the two authorization forms as form data and other bodies as JSON. Logs refusals and
 * answers requests that fail to decode.
 */
const policy = (uiUrl: Option.Option<string>) =>
  Layer.succeed(AuthenticationHttpPolicy)((handler, { endpoint, group }) =>
    Effect.gen(function* () {
      const operation = `${group.identifier}.${endpoint.identifier}`;
      const request = yield* HttpServerRequest.HttpServerRequest;
      const decoded =
        endpoint.payload.size === 0 || endpoint.payload.has("application/x-www-form-urlencoded")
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
          Predicate.hasProperty(error, "code")
            ? Effect.logWarning(
                publicAuthPaths.has(endpoint.path)
                  ? "Sign-in request refused"
                  : "Authentication request refused",
                { operation, code: String(error.code) },
              )
            : Effect.void,
        ),
        Effect.catchIf(
          (error): error is typeof error & HttpApiError.HttpApiSchemaError =>
            isRequestDecodingError(error),
          (error) =>
            Effect.logWarning("Request refused because it doesn't decode", {
              operation,
              part: error.kind,
            }).pipe(Effect.andThen(undecodedRequest(uiUrl, operation, requestInvalid(error)))),
        ),
      );
    }),
  );

/** A non-admin device can only inspect and revoke its own token. */
const deviceOnly = Effect.map(accessEffect, (access) =>
  Option.isSome(access.token) &&
  access.token.value.kind === "device" &&
  !permits(access.permissions, "admin", InstanceScope.make())
    ? Option.some(access.token.value.id)
    : Option.none<TokenId>(),
);

const authHandlers = (services: AuthServices) => {
  const { authentication: auth, store, github } = services;
  const app = appSignIn(auth);
  const secure = auth.origin.startsWith("https:");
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
        Effect.map(auth.githubAvailable, (available) => ({
          github: available,
          uiUrl: Option.getOrNull(auth.uiUrl),
        })),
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
          // A device token lists plugin operations; another credential has no list to show.
          ...Option.match(access.pluginOperations, {
            onNone: () => ({}),
            onSome: (pluginOperations) => ({ pluginOperations }),
          }),
          ...Option.match(access.refusal, {
            onNone: () => ({}),
            onSome: (refusal) => ({ refusal: plainText(refusal.message) }),
          }),
        })),
      )
      .handle("link", () =>
        Effect.gen(function* () {
          const access = yield* accessEffect;
          if (access.credential !== "local")
            return yield* apiError(AccessDenied, {
              reason: "local",
              permission: "admin",
              operation: `${AuthApi.identifier}.link`,
              scope: "instance",
              project: "",
            });
          return { url: yield* auth.link };
        }),
      )
      .handle("consumeLink", ({ payload }) =>
        Effect.gen(function* () {
          const issued = yield* auth.consumeLink(payload.token, Option.fromUndefinedOr(payload.as));
          const bootstrap = (yield* store.members).length === 0;
          if (payload.as === "token")
            return { ok: true as const, bootstrap, token: Redacted.value(issued.secret) };
          yield* startSession(issued, auth.origin);
          return { ok: true as const, bootstrap };
        }),
      )
      .handle("appRequest", ({ payload, request }) => app.create(payload, request))
      .handle("appToken", ({ payload }) => app.exchange(payload.code, payload.verifier))
      .handle("authorize", ({ query, request }) => app.authorize(query.request, request))
      .handle("authorizeSignIn", ({ payload, request }) =>
        app.signIn(payload.request, payload.link, request),
      )
      .handle("decide", ({ payload, request }) =>
        app.decide(payload.request, payload.csrf, payload.decision, request),
      )
      .handleRaw("github", ({ request, query }) =>
        Effect.gen(function* () {
          const access = yield* auth.authenticate(secretOf(request)).pipe(Effect.option);
          const bootstrap =
            query.app_request === undefined
              ? Option.isSome(access) && Option.isNone(access.value.member)
              : (yield* app.lookup(query.app_request)).bootstrap;
          const result = yield* auth.startWeb(bootstrap, Option.fromUndefinedOr(query.app_request));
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
            return yield* apiError(SignInUnverified, {});
          const appRequest = yield* auth.appRequestForState(query.state);
          if (Option.isSome(appRequest)) {
            // A setup-capable request can expire or be evicted during GitHub sign-in.
            const pending = yield* app.lookup(appRequest.value).pipe(Effect.option);
            if (Option.isNone(pending)) return expiredPage();
          }
          const firstSignIn = (yield* store.members).length === 0;
          const result = yield* auth.finishWeb(query.state, query.code).pipe(Effect.result);
          if (result._tag === "Failure") {
            if (Option.isNone(appRequest)) return yield* result.failure;
            yield* Effect.logWarning("GitHub app sign-in refused", { code: result.failure.code });
            return page(plainText(result.failure.message));
          }
          const issued = result.success;
          const signedIn = coreMessage("auth.app_signed_in", {}).message;
          const response = Option.isNone(appRequest)
            ? callbackPage(
                auth.uiUrl,
                firstSignIn ? WebRoutes.setup({}) : WebRoutes.home(),
                signedIn,
              )
            : page(signedIn, {
                redirect: {
                  url: authorizePath(appRequest.value),
                  label: coreMessage("auth.app_continue", {}).message,
                },
              });
          return response.pipe(
            (response) => withSession(issued, auth.origin, response),
            HttpServerResponse.expireCookieUnsafe(STATE_COOKIE, { path: "/api/auth" }),
          );
        }).pipe(
          Effect.catch((error) =>
            Effect.logWarning("GitHub sign-in refused", { code: error.code }).pipe(
              Effect.as(signInRefused(auth.uiUrl, error.message)),
            ),
          ),
        ),
      )
      .handle("device", ({ payload }) =>
        Effect.map(auth.startDevice(payload), (started) => ({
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
              : yield* Effect.map(memberOf("addMember"), ({ login }) => login);
          const only = yield* auth.soleMember;
          if (Option.isSome(only)) {
            yield* Effect.logWarning(
              "Refused to add a member while the instance acts as a personal identity",
              { login: only.value.login },
            );
            return yield* apiError(PersonalIdentityMembers, {
              login: only.value.login,
              action: "add",
            });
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
          const actor = yield* memberOf("tokens");
          const tokens = yield* store.tokens(actor.id);
          const own = yield* deviceOnly;
          return tokens
            .filter((token) => Option.isNone(own) || token.id === own.value)
            .map(
              ({
                id,
                name,
                createdAt,
                lastUsedAt,
                kind,
                scopes,
                operations,
                pluginOperations,
                expiresAt,
              }) => ({
                id,
                name,
                createdAt,
                lastUsedAt,
                kind,
                scopes,
                pluginOperations,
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
          const operations = yield* Effect.transposeOption(
            Option.map(Option.fromUndefinedOr(payload.operations), knownOperations),
          );
          const declared = yield* declaredPluginOperations;
          const issued = yield* auth.createToken(
            secretOf(request),
            {
              name: payload.name,
              scopes: payload.scopes,
              operations,
              pluginOperations: payload.pluginOperations ?? [],
              expiresAt: Option.fromUndefinedOr(payload.expiresAt),
            },
            declared,
          );
          return { token: Redacted.value(issued.secret) };
        }),
      )
      .handle("setScopes", ({ params, payload, request }) =>
        Effect.gen(function* () {
          const { scopes, operations, pluginOperations } = payload;
          const change =
            operations === undefined
              ? OperationCeilingChange.Keep()
              : operations === null
                ? OperationCeilingChange.Remove()
                : OperationCeilingChange.Replace({
                    operations: yield* knownOperations(operations),
                  });
          const declared = yield* declaredPluginOperations;
          yield* auth.setScopes(
            secretOf(request),
            params.id,
            scopes,
            change,
            pluginOperations === undefined
              ? PluginOperationsChange.Keep()
              : PluginOperationsChange.Replace({ operations: pluginOperations }),
            declared,
          );
          return acknowledged;
        }),
      )
      .handle("revokeToken", ({ params }) =>
        Effect.gen(function* () {
          const actor = yield* memberOf("revokeToken");
          const own = yield* deviceOnly;
          if (Option.isSome(own) && params.id !== own.value)
            return yield* apiError(AccessDenied, {
              reason: "browser_session_required",
              permission: "read",
              operation: "authentication.revokeToken",
              scope: "any",
              project: "",
            });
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
  const guard = HttpRouter.middleware<{ handles: GuardRefusal }>()((handler) =>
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
      const routeOperation = routeOperations.get(`${route.method} ${route.path}`);
      // The operation of a guarded group, whose credential and permission the guard checks.
      const operation = guardedGroups.some(({ identifier }) =>
        routeOperation?.startsWith(`${identifier}.`),
      )
        ? routeOperation
        : undefined;
      const requirement = operation === undefined ? undefined : operationPermissions.get(operation);
      const denied = (reason: AccessDenied["data"]["reason"]) =>
        apiError(AccessDenied, {
          reason,
          permission: requirement === "admin" || requirement === "setup" ? "admin" : "read",
          operation: routeOperation ?? `${route.method} ${route.path}`,
          scope: requirement === "admin" || requirement === "setup" ? "instance" : "any",
          project: "",
        });
      // A member whom a personal identity refuses reads why and signs out, and nothing else.
      if (Option.isSome(access.refusal) && !refusedRoutes.has(route.path))
        return yield* denied("personal_identity");
      yield* logStaleCeiling(access);
      if (
        operation !== undefined &&
        !ceilingExempt.has(operation) &&
        !ceilingAdmits(access.operations, operation)
      ) {
        yield* Effect.logWarning("Operation refused by the token's operation ceiling", {
          operation,
        });
        return yield* denied("token_ceiling");
      }
      if (
        (access.credential === "turn" || access.credential === "call") &&
        operation !== undefined
      ) {
        yield* Effect.logWarning("Supervisor credential refused outside the operator API", {
          operation,
          credential: access.credential,
        });
        return yield* denied("operator_api_only");
      }
      if (requirement === "local" && access.credential !== "local") return yield* denied("local");
      if (requirement === "admin" && !permits(access.permissions, "admin", InstanceScope.make()))
        return yield* denied("permission");
      if (
        requirement === "setup" &&
        access.credential !== "bootstrap" &&
        !permits(access.permissions, "admin", InstanceScope.make())
      )
        return yield* denied("permission");
      if (
        access.credential === "bootstrap" &&
        requirement !== "setup" &&
        route.path !== "/api/auth/session" &&
        route.path !== "/api/auth/sign-out"
      ) {
        yield* Effect.logWarning("Setup session refused outside setup", {
          route: route.path,
        });
        return yield* denied("setup_incomplete");
      }
      if (
        requirement === "tokens" &&
        operation !== "authentication.tokens" &&
        operation !== "authentication.revokeToken" &&
        Option.isSome(access.token) &&
        access.token.value.kind === "device" &&
        !permits(access.permissions, "admin", InstanceScope.make())
      )
        return yield* denied("browser_session_required");
      const sole = yield* auth.soleMember;
      const bearer = request.headers.authorization?.startsWith("Bearer ") === true;
      if (!bearer && request.method !== "GET" && request.headers["x-usine-csrf"] !== access.csrf) {
        yield* Effect.logWarning("Session write refused without its CSRF token");
        return yield* apiError(CrossSiteRequest, { reason: "csrf" });
      }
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
        Effect.provideService(RequestPluginOperations, access.pluginOperations),
        Effect.provideService(
          ChangeAccess,
          auth
            .authenticate(secretOf(request))
            .pipe(Effect.flatMap((current) => streamAccess(access, current))),
        ),
        Effect.provideService(RequestAccess, Option.some(access)),
        Effect.provideService(RequestMember, access.member),
        Effect.provideService(
          RuleSaver,
          Option.getOrUndefined(
            Option.map(access.member, ({ id, login }) => ({
              member: TurnMember.make({ id, login }),
              credential: Option.match(access.token, {
                onNone: () => PostedWithSession.make({}),
                onSome: ({ id }) => PostedWithToken.make({ tokenId: id }),
              }),
            })),
          ),
        ),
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
      Effect.catchIf(Schema.is(GuardRefusal), (error) =>
        Effect.logWarning("Authentication request refused", { code: error.code }).pipe(
          Effect.andThen(refusalResponse(error)),
        ),
      ),
      Effect.map(sensitive),
    ),
  );
  const routes = HttpApiBuilder.layer(AccountApi).pipe(
    Layer.provide(authHandlers(services)),
    Layer.provide(setupHandlers(auth.origin, auth.uiUrl)),
    Layer.provide(providerHandlers),
    Layer.provide(policy(auth.uiUrl)),
    Layer.provide(NodeHttpServer.layerHttpServices),
    Layer.provide(guard.layer),
  );
  return { routes, guard };
};
