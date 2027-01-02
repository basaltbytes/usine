import { Can } from "@usine/core/can";
import { StaleOn, staleOn } from "./changes.ts";
import {
  GitHubUserId,
  InstanceScope,
  PermissionGrant,
  TokenId,
  administratorPermissions,
} from "@usine/core/access";
import { OperatorActor, OperatorLogin } from "@usine/core/operator";
import { OperationName } from "@usine/core/plugin";
import {
  ConfigurationMissing,
  ExpiryBeyondCaller,
  AppRequestUnknown,
  AppReturnRefused,
  AppCodeRefused,
  AppRequestLimit,
  DeviceRequestLimit,
  ExpiryInPast,
  GitHubAuthorizationFailed,
  GitHubAuthorizationRefused,
  GitHubSignInOff,
  GitHubSignInUnavailable,
  LastAdmin,
  LoginTaken,
  MemberExists,
  NotAMember,
  OperationsExceeded,
  PersonalIdentityMembers,
  PluginOperationsExceeded,
  PersonalIdentityOnly,
  PollTooSoon,
  PostingCredentialRevoked,
  ScopesExceeded,
  SessionScopesFixed,
  SetupCompleted,
  sharedErrors,
  SignInExpired,
  SignInLinkInvalid,
  SignInRateLimited,
  StoreFailed,
  TokenNotFound,
  UnknownOperations,
  UnknownPluginOperations,
} from "./errors/errors.ts";
import { type Brand, Effect, Schema, Struct } from "effect";
import {
  HttpApi,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiMiddleware,
  HttpApiSchema,
  OpenApi,
} from "effect/http-api";

/**
 * Where the server runs standalone SQLite reads: in its reader worker, on the main connection as a
 * fallback, or on the main connection while the worker restarts.
 */
export const SqliteReaderState = Schema.Literals(["worker", "fallback", "respawning"]);
export type SqliteReaderState = typeof SqliteReaderState.Type;

/** A GitHub account: its login and its numeric user ID. */
export class GitHubUser extends Schema.Class<GitHubUser, Brand.Brand<"@usine/api/auth/GitHubUser">>(
  "GitHubUser",
)({
  login: OperatorLogin,
  id: GitHubUserId,
}) {}

/** A member of the instance: a GitHub account that can sign in, and who enrolled it and when. */
export class Member extends Schema.Class<Member, Brand.Brand<"@usine/api/auth/Member">>("Member")({
  ...GitHubUser.fields,
  addedAt: Schema.Finite,
  addedBy: OperatorActor,
  /**
   * `true` when a personal identity enrolled the member, which a switch back to the GitHub App
   * removes.
   */
  personalIdentity: Schema.optionalKey(Schema.Literal(true)),
}) {}

/** The name of an instance token, such as the device that it signs in. */
export const TokenName = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)).pipe(
  Schema.brand("TokenName"),
);
export type TokenName = typeof TokenName.Type;
/** An OpenAPI operation ID, such as `operator.approve`. */
export const OperationId = Schema.String.check(
  Schema.isPattern(/^[a-z]+\.[A-Za-z]+$/u, {
    message: "Expected an operation ID, such as operator.approve",
  }),
).pipe(Schema.brand("OperationId"));
export type OperationId = typeof OperationId.Type;
/**
 * The fields of an instance token that the server stores and lists. `scopes` defaults to instance
 * admin for a token stored before scopes existed.
 */
export const tokenFields = {
  id: TokenId,
  name: TokenName,
  createdAt: Schema.Finite,
  lastUsedAt: Schema.Finite,
  scopes: Schema.Array(PermissionGrant).pipe(
    Schema.withDecodingDefaultKey(
      Effect.succeed([{ permission: "admin", scope: InstanceScope.make() }]),
    ),
    Schema.withConstructorDefault(Effect.succeed(administratorPermissions)),
  ),
  kind: Schema.Literals(["session", "device"]),
};

/** The body of `consumeLink`: the one-time token of a sign-in link. */
export const ConsumeLink = Schema.Struct({
  as: Schema.optionalKey(Schema.Literal("token")),
  token: Schema.NonEmptyString,
});
export const AppReturnUrl = Schema.String.check(Schema.isMaxLength(2048));
const requestedScope = PermissionGrant.check(
  Schema.makeFilter(({ scope }) => scope._tag !== "Project" || scope.project.length <= 256, {
    message: "Project names in requested scopes can have at most 256 characters.",
  }),
);
/** The body of `device`: the name of the device token to create. */
export const StartDevice = Schema.Struct({
  name: TokenName,
  scopes: Schema.optionalKey(Schema.Array(requestedScope).check(Schema.isMaxLength(64))),
  expiresAt: Schema.optionalKey(Schema.Finite),
});
export const AppRequest = Schema.Struct({
  ...StartDevice.fields,
  challenge: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{43}$/u)),
  returnTo: AppReturnUrl,
});
const html = Schema.String.pipe(HttpApiSchema.asText({ contentType: "text/html" }));
export const AppRequestId = Schema.NonEmptyString.pipe(Schema.brand("AppRequestId"));
export type AppRequestId = typeof AppRequestId.Type;
const requestId = Schema.Struct({ request: AppRequestId });
/** The body of `pollDevice`: the ID of the challenge that `device` returned. */
export const PollDevice = Schema.Struct({ id: Schema.NonEmptyString });
/** The body of `addMember`: the GitHub login to enroll. */
export const AddMember = Schema.Struct({ login: OperatorLogin });
const acknowledged = Schema.Struct({ ok: Schema.Literal(true) }).annotate({
  description: "The request completed successfully.",
});
/** The refusals of a credential that a supervisor turn or call posted with. */
const credentialErrors = [StoreFailed, PersonalIdentityOnly, PostingCredentialRevoked] as const;
/** The refusals of a request that GitHub sign-in starts or completes. */
const gitHubSignInErrors = [
  SignInRateLimited,
  GitHubSignInOff,
  GitHubSignInUnavailable,
  GitHubAuthorizationFailed,
] as const;
/** The refusals of an enrollment, or of a sign-in that updates a member's login. */
const enrollmentErrors = [
  StoreFailed,
  NotAMember,
  MemberExists,
  LoginTaken,
  SetupCompleted,
  ConfigurationMissing,
] as const;
/** The refusals of a token request beyond the caller's own access. */
const tokenErrors = [
  ...credentialErrors,
  UnknownOperations,
  ScopesExceeded,
  OperationsExceeded,
  UnknownPluginOperations,
  PluginOperationsExceeded,
  ExpiryBeyondCaller,
] as const;

/**
 * Server middleware of the sign-in, setup, and provider groups. It checks each request's credential
 * and permission, reads every request body as JSON, and answers a request whose parameters, query,
 * or body don't decode with `request.invalid`, or, on a GitHub callback, with the redirect of a
 * refused callback. Servers must provide it; generated clients don't need it.
 */
export class AuthenticationHttpPolicy extends HttpApiMiddleware.Service<AuthenticationHttpPolicy>()(
  "@usine/api/AuthenticationHttpPolicy",
  {
    /** The errors that every endpoint of these groups can answer: `access.denied`, `request.invalid`, `auth.unauthenticated`, `auth.cross_site_request`, and `api.version_mismatch`. */
    error: sharedErrors,
  },
) {}

const operations = Schema.Array(OperationId).annotate({
  description:
    "Operation IDs from this document, such as operator.approve, that the token may call. Requests also need the token's scopes.",
});
const pluginOperations = Schema.Array(OperationName).annotate({
  description:
    "Operations of loaded plugins, such as sentry.recheck, that the token may call through the operations route, and that an agent with the token may call through the MCP tool callOperation. Calls also need the operation's permission.",
});
/** A device token or browser session of the member, without its secret. */
export const TokenView = Schema.Struct({
  ...Struct.pick(tokenFields, ["id", "name", "createdAt", "lastUsedAt", "kind", "scopes"]),
  operations: Schema.optionalKey(operations),
  pluginOperations: pluginOperations.annotate({
    description:
      "The plugin operations that the token lists, empty by default. A name whose plugin is no longer loaded stays listed and admits nothing.",
  }),
  unknownOperations: Schema.optionalKey(operations).annotate({
    description:
      "The operation IDs of the ceiling that match no operation, such as an ID that a release renamed. The token cannot call them.",
  }),
  expiresAt: Schema.NullOr(Schema.Finite).annotate({
    description: "Epoch milliseconds of expiry, or null for a device token without one.",
  }),
});
export type TokenView = typeof TokenView.Type;
/** The body of `setScopes`. */
export const TokenScopes = Schema.Struct({
  scopes: Schema.Array(PermissionGrant),
  operations: Schema.optionalKey(
    Schema.NullOr(operations).annotate({
      description:
        "Replaces the operation ceiling. Null removes it; an absent key keeps the current ceiling.",
    }),
  ),
  pluginOperations: Schema.optionalKey(
    pluginOperations.annotate({
      description:
        "Replaces the plugin operations that the token lists; an absent key keeps them. A name that the token lists already stays, even when its plugin is no longer loaded.",
    }),
  ),
});
/** The body of `createToken`. */
export const CreateToken = Schema.Struct({
  name: TokenName,
  scopes: Schema.Array(PermissionGrant),
  operations: Schema.optionalKey(operations),
  pluginOperations: Schema.optionalKey(pluginOperations),
  expiresAt: Schema.optionalKey(
    Schema.Finite.annotate({
      description: "Epoch milliseconds after which the token stops authenticating.",
    }),
  ),
});

/**
 * What a member may do on the instance now: one entry per operation that is scoped to the instance
 * and needs more than read, reads included; an entry per kind of configuration entity that they
 * may create; and whether they may talk to the supervisor in the instance's scope.
 */
export const InstanceCan = Schema.Struct({
  members: Can,
  addMember: Can,
  removeMember: Can,
  tokens: Can,
  createToken: Can,
  setScopes: Can,
  revokeToken: Can,
  upgradeStatus: Can,
  checkUpgrade: Can,
  requestUpgrade: Can,
  cancelUpgrade: Can,
  checkGitHubAccess: Can,
  githubAccess: Can,
  workers: Can,
  configurationRepositories: Can,
  setup: Can,
  createEntity: Schema.Struct({
    settings: Can,
    worker: Can,
    repository: Can,
    project: Can,
    label: Can,
    loop: Can,
    agent: Can,
    binding: Can,
    rule: Can,
    plugin: Can,
  }),
  converse: Can,
});
export type InstanceCan = typeof InstanceCan.Type;

/** Sign-in, browser sessions, instance tokens, and membership. */
export const AuthApi = HttpApiGroup.make("authentication")
  .annotate(OpenApi.Title, "Sign-in and members")
  .annotate(
    OpenApi.Description,
    "GitHub sign-in, browser sessions, instance tokens, and membership.",
  )
  .add(
    HttpApiEndpoint.get("health", "/api/health", {
      success: Schema.Struct({
        ok: Schema.Literal(true),
        sqliteReader: Schema.optionalKey(SqliteReaderState),
      }),
    })
      .annotate(StaleOn, "never")
      .annotate(OpenApi.Summary, "Check server health")
      .annotate(
        OpenApi.Description,
        "Public liveness check with the SQLite reader state; does not require instance setup.",
      ),
    HttpApiEndpoint.get("info", "/api/auth/info", {
      success: Schema.Struct({
        github: Schema.Boolean,
        uiUrl: Schema.NullOr(Schema.String),
        /** The command that prints a one-time sign-in link when it runs in the instance folder. */
        signInLinkCommand: Schema.String,
      }),
    })
      .annotate(StaleOn, "never")
      .annotate(OpenApi.Summary, "Read sign-in availability")
      .annotate(
        OpenApi.Description,
        "Reports whether GitHub sign-in is available, the public UI origin, or null when there is no UI, and the command that prints a one-time sign-in link in the instance folder, such as `npm run usine -- sign-in-link`.",
      ),
    HttpApiEndpoint.get("session", "/api/auth/session", {
      success: Schema.Struct({
        member: Schema.NullOr(Member),
        permissions: Schema.Array(PermissionGrant),
        operations: Schema.optionalKey(operations),
        /** The plugin operations that a device token lists; absent for other credentials. */
        pluginOperations: Schema.optionalKey(pluginOperations),
        /** What this member may do on the instance now, by operation ID. */
        can: InstanceCan,
        /** The grants that this member may give a device token. */
        grantable: Schema.Array(PermissionGrant),
        csrf: Schema.String,
        refusal: Schema.optionalKey(Schema.String),
      }),
    })
      // `grantable` names each configured project.
      .annotate(StaleOn, staleOn({ kind: "configuration" }))
      .annotate(OpenApi.Summary, "Read the current session")
      .annotate(
        OpenApi.Description,
        "Returns the signed-in member, effective permissions, the device token's operation ceiling and the plugin operations that it lists, `can` (what the member may do on the instance now: each instance operation that needs more than read, the configuration entities they may create, and whether they may talk to the supervisor, each refused with its reason), `grantable` (the grants they may give a device token), and the CSRF token. Setup sessions have a null member. While the instance acts on GitHub with a personal identity, another member's session has no permissions and a `refusal` that says why; it can only read the session and sign out.",
      ),
    HttpApiEndpoint.post("link", "/api/auth/link", {
      success: Schema.Struct({ url: Schema.String }),
      error: [SignInRateLimited, StoreFailed],
    })
      .annotate(OpenApi.Summary, "Create a sign-in link")
      .annotate(
        OpenApi.Description,
        "Requires the local admin bearer token. Returns a single-use link valid for ten minutes, or its bare token when there is no UI.",
      ),
    HttpApiEndpoint.post("consumeLink", "/api/auth/link/consume", {
      payload: ConsumeLink,
      success: Schema.Struct({
        ok: Schema.Literal(true),
        bootstrap: Schema.Boolean,
        token: Schema.optionalKey(Schema.String),
      }),
      error: [SignInLinkInvalid, SignInRateLimited, ...enrollmentErrors],
    })
      .annotate(OpenApi.Summary, "Consume a sign-in link")
      .annotate(
        OpenApi.Description,
        "Consumes the link and sets session cookies. With as set to token, returns a member device token without setting cookies.",
      ),
    HttpApiEndpoint.post("appRequest", "/api/auth/app/requests", {
      payload: AppRequest,
      success: requestId,
      error: [AppReturnRefused, AppRequestLimit, ExpiryInPast],
    })
      .annotate(OpenApi.Summary, "Start browser sign-in with a SHA-256 verifier challenge")
      .annotate(
        OpenApi.Description,
        "Open the authorization page with the returned request ID within ten minutes.",
      ),
    HttpApiEndpoint.post("appToken", "/api/auth/app/token", {
      payload: Schema.Struct({ code: Schema.NonEmptyString, verifier: Schema.NonEmptyString }),
      success: Schema.Struct({ token: Schema.String }),
      error: [AppCodeRefused, StoreFailed, PersonalIdentityOnly, ExpiryInPast, NotAMember],
    })
      .annotate(OpenApi.Summary, "Exchange a one-time authorization code")
      .annotate(
        OpenApi.Description,
        "Present the code and original verifier within 60 seconds to receive a device token.",
      ),
    HttpApiEndpoint.get("authorize", "/api/auth/app/authorize", {
      query: requestId,
      success: html,
      error: [StoreFailed],
    })
      .annotate(StaleOn, "never")
      .annotate(OpenApi.Summary, "Authorize an app")
      .annotate(OpenApi.Description, "Sign in and review a client request in the browser."),
    HttpApiEndpoint.post("authorizeSignIn", "/api/auth/app/authorize/sign-in", {
      payload: Schema.Struct({ ...requestId.fields, link: Schema.String }).pipe(
        HttpApiSchema.asFormUrlEncoded(),
      ),
      success: [html, HttpApiSchema.Empty(303)],
    })
      .annotate(OpenApi.Summary, "Sign in on the authorization page")
      .annotate(
        OpenApi.Description,
        "Consumes a link or its token and returns to the authorization page.",
      ),
    HttpApiEndpoint.post("decide", "/api/auth/app/authorize", {
      payload: Schema.Struct({
        ...requestId.fields,
        csrf: Schema.String,
        decision: Schema.Literals(["approve", "deny"]),
      }).pipe(HttpApiSchema.asFormUrlEncoded()),
      success: html,
      error: [StoreFailed],
    })
      .annotate(OpenApi.Summary, "Approve or deny an app")
      .annotate(
        OpenApi.Description,
        "Requires a browser session and its CSRF token. Returns the decision to the client.",
      ),
    HttpApiEndpoint.get("github", "/api/auth/github", {
      query: Schema.Struct({ app_request: Schema.optionalKey(AppRequestId) }),
      success: HttpApiSchema.Empty(302),
      error: [...gitHubSignInErrors, AppRequestUnknown],
    })
      .annotate(StaleOn, "never")
      .annotate(OpenApi.Summary, "Start GitHub web sign-in")
      .annotate(
        OpenApi.Description,
        "Redirects to GitHub and sets a short-lived state cookie. First enrollment requires a setup session or an app_request created with setup authority.",
      ),
    HttpApiEndpoint.get("callback", "/api/auth/callback", {
      query: Schema.Struct({ state: Schema.String, code: Schema.String }),
      success: [HttpApiSchema.Empty(302), html],
    })
      .annotate(StaleOn, "never")
      .annotate(OpenApi.Summary, "Complete GitHub web sign-in")
      .annotate(
        OpenApi.Description,
        "Verifies state against the browser cookie and sets a session. Returns to the UI or displays a result page for app sign-in and instances without a UI.",
      ),
    HttpApiEndpoint.post("device", "/api/auth/device", {
      payload: StartDevice,
      success: Schema.Struct({
        id: Schema.String,
        userCode: Schema.String,
        verificationUri: Schema.String,
        interval: Schema.Finite,
      }),
      error: [...gitHubSignInErrors, DeviceRequestLimit, ExpiryInPast],
    })
      .annotate(OpenApi.Summary, "Start device sign-in")
      .annotate(
        OpenApi.Description,
        "Returns a challenge, GitHub user code, verification URL, and polling interval in seconds.",
      ),
    HttpApiEndpoint.post("pollDevice", "/api/auth/device/poll", {
      payload: PollDevice,
      success: Schema.Union([
        Schema.Struct({ pending: Schema.Literal(true) }),
        Schema.Struct({ token: Schema.String }),
      ]),
      error: [
        ...gitHubSignInErrors,
        ...enrollmentErrors,
        SignInExpired,
        PollTooSoon,
        ExpiryInPast,
        PersonalIdentityOnly,
        GitHubAuthorizationRefused,
      ],
    })
      .annotate(OpenApi.Summary, "Poll device sign-in")
      .annotate(
        OpenApi.Description,
        "Returns pending until authorization completes, then returns the instance token once. Honor the polling interval.",
      ),
    HttpApiEndpoint.post("signOut", "/api/auth/sign-out", {
      success: acknowledged,
      error: credentialErrors,
    })
      .annotate(OpenApi.Summary, "Sign out")
      .annotate(OpenApi.Description, "Revokes the current credential and expires browser cookies."),
    HttpApiEndpoint.get("members", "/api/members", {
      success: Schema.Array(Member),
      error: StoreFailed,
    })
      .annotate(StaleOn, "never")
      .annotate(OpenApi.Summary, "List members")
      .annotate(
        OpenApi.Description,
        "Returns enrolled members. Requires a member session or token.",
      ),
    HttpApiEndpoint.post("addMember", "/api/members", {
      payload: AddMember,
      success: acknowledged,
      error: [
        PersonalIdentityMembers,
        GitHubAuthorizationFailed,
        StoreFailed,
        MemberExists,
        SetupCompleted,
      ],
    })
      .annotate(OpenApi.Summary, "Add a member")
      .annotate(
        OpenApi.Description,
        "Resolves the GitHub login to a numeric identity and enrolls the member.",
      ),
    HttpApiEndpoint.delete("removeMember", "/api/members/:id", {
      params: { id: Schema.FiniteFromString.pipe(Schema.decodeTo(GitHubUserId)) },
      success: acknowledged,
      error: [PersonalIdentityMembers, LastAdmin, StoreFailed],
    })
      .annotate(OpenApi.Summary, "Remove a member")
      .annotate(
        OpenApi.Description,
        "Revokes the member credentials and removes membership. The last member cannot be removed.",
      ),
    HttpApiEndpoint.get("tokens", "/api/tokens", {
      success: Schema.Array(TokenView),
      error: StoreFailed,
    })
      .annotate(StaleOn, "never")
      .annotate(OpenApi.Summary, "List member tokens")
      .annotate(
        OpenApi.Description,
        "Lists active devices and browser sessions without secrets. A non-admin device sees only its own entry.",
      ),
    HttpApiEndpoint.post("createToken", "/api/tokens", {
      payload: CreateToken,
      success: Schema.Struct({ token: Schema.String }),
      error: [...tokenErrors, ExpiryInPast, NotAMember],
    })
      .annotate(OpenApi.Summary, "Create a scoped token")
      .annotate(
        OpenApi.Description,
        "Creates a device token whose scopes are a subset of the caller's effective permissions, with an optional operation ceiling, the plugin operations that it may call, and an optional expiry. A plugin operation must be declared by a loaded plugin, and the caller must hold its permission in some scope; an operation of usine is never listed. The secret is returned once.",
      ),
    HttpApiEndpoint.put("setScopes", "/api/tokens/:id/scopes", {
      params: { id: TokenId },
      payload: TokenScopes,
      success: acknowledged,
      error: [...tokenErrors, SessionScopesFixed, TokenNotFound],
    })
      .annotate(OpenApi.Summary, "Set token scopes")
      .annotate(
        OpenApi.Description,
        "Sets the scope ceiling, the operation ceiling, and the listed plugin operations for one of the member's device tokens. Requests also check current role bindings. Browser sessions follow role bindings and reject scope edits.",
      ),
    HttpApiEndpoint.delete("revokeToken", "/api/tokens/:id", {
      params: { id: TokenId },
      success: acknowledged,
      error: StoreFailed,
    })
      .annotate(OpenApi.Summary, "Revoke a token")
      .annotate(
        OpenApi.Description,
        "Revokes a device or browser session belonging to the current member. A non-admin device can only revoke itself.",
      ),
  )
  .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" })
  .middleware(AuthenticationHttpPolicy);
