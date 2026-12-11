import { MemberAccess } from "./access.ts";
import {
  type AccessScope,
  administratorPermissions,
  intersectPermissions,
  type Permission,
  permits,
  type PermissionGrant,
} from "@usine/core/access";
import type { OperationName } from "@usine/core/plugin";
import { permitsSomewhere } from "@usine/orchestrator/operator/http";
import type { UiOrigin, UsineConfig } from "@usine/config/factory";
import { OperatorLogin } from "@usine/core/operator";
import { Clock, Context, Effect, Layer, Option, Redacted, Ref, type Scope } from "effect";
import { SecureRandom } from "effect/crypto";
import { type PostingCredential, turnGrants } from "@usine/core/conversation";
import { HttpServerRequest } from "effect/http";
import type { IpNetwork } from "effect/net";
import { type ClientAddress, clientAddress } from "./client.ts";
import { GitHubSignIn } from "./github.ts";
import {
  AccessDenied,
  ConfigurationMissing,
  ExpiryBeyondCaller,
  ExpiryInPast,
  GitHubAuthorizationFailed,
  GitHubAuthorizationRefused,
  GitHubSignInOff,
  GitHubSignInUnavailable,
  LastAdmin,
  LoginTaken,
  MemberExists,
  NoPersonalIdentity,
  NotAMember,
  OperationsExceeded,
  PersonalIdentityMembers,
  PersonalIdentityOnly,
  PluginOperationsExceeded,
  PollTooSoon,
  PostingCredentialRevoked,
  ScopesExceeded,
  SessionScopesFixed,
  SetupCompleted,
  SignInExpired,
  SignInLinkInvalid,
  SignInRateLimited,
  StoreFailed,
  TokenNotFound,
  Unauthenticated,
  UnknownPluginOperations,
} from "@usine/api/errors";
import { apiError } from "@usine/api/messages";
import {
  ceilingAdmits,
  listsPluginOperation,
  GitHubUser,
  type GitHubUserId,
  InstanceToken,
  Member,
  NO_EXPIRY,
  OperationCeilingChange,
  type OperationId,
  PluginOperationsChange,
  TokenId,
  TokenName,
  type TokenHash,
} from "./model.ts";
import { AuthStore } from "./store.ts";
import { randomSecret, secretHash } from "./crypto.ts";

export interface Access {
  readonly credential: "local" | "bootstrap" | "member" | "turn" | "call";
  readonly member: Option.Option<Member>;
  readonly token: Option.Option<InstanceToken>;
  readonly csrf: string;
  readonly permissions: ReadonlyArray<PermissionGrant>;
  /** The operations a device token may call; `None` when the credential has no operation ceiling. */
  readonly operations: Option.Option<ReadonlyArray<OperationId>>;
  /**
   * The plugins' operations that a credential from a device token may call: the token's list,
   * whether or not it has an operation ceiling. `None` for a credential that stands for its
   * member, such as a browser session, which may call every operation its permissions allow.
   */
  readonly pluginOperations: Option.Option<ReadonlyArray<OperationName>>;
  /**
   * Why a personal identity keeps this member from signing in. Such a credential has no
   * permissions; it can only read its session and sign out.
   */
  readonly refusal: Option.Option<PersonalIdentityOnly>;
}
/** The expiry of a device token that has one; `None` for other credentials. */
const deviceExpiry = (caller: Access): Option.Option<number> =>
  Option.filter(
    caller.token,
    ({ kind, expiresAt }) => kind === "device" && expiresAt !== NO_EXPIRY,
  ).pipe(Option.map(({ expiresAt }) => expiresAt));
/** What the credential that posted a message can do now. */
export interface PostingAccess {
  readonly member: Member;
  readonly permissions: ReadonlyArray<PermissionGrant>;
  readonly operations: Option.Option<ReadonlyArray<OperationId>>;
  /** The posting device token's plugin operations; `None` for a browser session. */
  readonly pluginOperations: Option.Option<ReadonlyArray<OperationName>>;
}
/** A device token that a member creates for a client. */
export interface TokenRequest {
  readonly name: TokenName;
  readonly scopes: ReadonlyArray<PermissionGrant>;
  readonly operations: Option.Option<ReadonlyArray<OperationId>>;
  /** The plugins' operations that the token may call; none by default. */
  readonly pluginOperations?: ReadonlyArray<OperationName>;
  /** Epoch milliseconds after which the token stops authenticating. */
  readonly expiresAt: Option.Option<number>;
}
/** The permission of each operation that a loaded plugin declares, by name. */
export type DeclaredPluginOperations = ReadonlyMap<OperationName, Permission>;
export interface IssuedToken {
  readonly secret: Redacted.Redacted<string>;
  readonly csrf: string;
}
interface WebState {
  readonly expires: number;
  readonly bootstrap: boolean;
}
interface DeviceState {
  readonly expires: number;
  readonly code: Redacted.Redacted<string>;
  readonly nextPoll: number;
  readonly interval: number;
  readonly name: TokenName;
}
interface LimitWindow {
  readonly until: number;
  readonly count: number;
}
const TEN_MINUTES = 600_000;
const LIMIT_WINDOW = 60_000;
const CLIENT_LIMIT = 60;
const INSTANCE_LIMIT = 600;
const SESSION_LIFETIME = 30 * 24 * 60 * 60 * 1000;

/** Why a credential that a supervisor turn or call posted with no longer authenticates. */
type CredentialRefusal = StoreFailed | PersonalIdentityOnly | PostingCredentialRevoked;
/** Why the instance can't enroll a member, or update a member's login, at sign-in. */
type EnrollmentRefusal =
  | StoreFailed
  | NotAMember
  | MemberExists
  | LoginTaken
  | SetupCompleted
  | ConfigurationMissing;
/** Why GitHub sign-in can't start. */
type GitHubSignInRefusal = SignInRateLimited | GitHubSignInOff | GitHubSignInUnavailable;
/** Why a request for a token beyond the caller's access is refused. */
type TokenRefusal =
  | CredentialRefusal
  | AccessDenied
  | ScopesExceeded
  | OperationsExceeded
  | UnknownPluginOperations
  | PluginOperationsExceeded
  | ExpiryBeyondCaller;

export class Authentication extends Context.Service<
  Authentication,
  {
    /**
     * Issues a device token. Each plugin operation that `request` lists must be one of `declared`,
     * the operations of the loaded plugins, whose permission the caller holds in some scope.
     */
    readonly createToken: (
      secret: string,
      request: TokenRequest,
      declared?: DeclaredPluginOperations,
    ) => Effect.Effect<IssuedToken, TokenRefusal | Unauthenticated | ExpiryInPast | NotAMember>;
    /**
     * Replaces a device token's scopes and applies `operations` and `pluginOperations`, which
     * keeps the listed plugin operations by default. A plugin operation that the token doesn't list
     * yet must be one of `declared`, whose permission the caller holds in some scope; one that it
     * lists stays, even once its plugin is gone. A caller's device token must list every operation
     * of the resulting list, kept ones included.
     */
    readonly setScopes: (
      secret: string,
      id: TokenId,
      scopes: ReadonlyArray<PermissionGrant>,
      operations: OperationCeilingChange,
      pluginOperations?: PluginOperationsChange,
      declared?: DeclaredPluginOperations,
    ) => Effect.Effect<void, TokenRefusal | Unauthenticated | SessionScopesFixed | TokenNotFound>;
    readonly removeMember: (
      id: GitHubUserId,
    ) => Effect.Effect<void, PersonalIdentityMembers | StoreFailed | LastAdmin>;
    /**
     * Returns the only account that can sign in while the instance acts on GitHub with a personal
     * identity, or `None` when every member can.
     */
    readonly soleMember: Effect.Effect<Option.Option<GitHubUser>>;
    /**
     * Makes `user`, the account of a personal identity, the only member who can sign in: makes it
     * an instance admin member, ends the setup sessions, and refuses the sessions, device tokens,
     * and supervisor turns of every other member, GitHub sign-in, new members, and the removal of
     * `user`. Other members keep their records and role bindings. `None` lets every member sign in
     * again.
     */
    readonly setSoleMember: (
      user: Option.Option<GitHubUser>,
    ) => Effect.Effect<void, EnrollmentRefusal>;
    /**
     * Opens a browser session for the only account that can sign in, which setup signs in once it
     * has checked the token of the personal identity. Fails with `auth.no_personal_identity` while
     * every member can sign in.
     */
    readonly soleMemberSession: Effect.Effect<
      IssuedToken,
      NoPersonalIdentity | NotAMember | StoreFailed
    >;
    readonly origin: UiOrigin;
    readonly origins: ReadonlyArray<UiOrigin>;
    readonly githubAvailable: Effect.Effect<boolean>;
    /**
     * Fails with `auth.personal_identity_only` for a member whom a personal identity keeps from
     * signing in.
     */
    readonly authenticate: (
      secret: string,
    ) => Effect.Effect<Access, Unauthenticated | CredentialRefusal>;
    /**
     * Like `authenticate`, but returns the access of a member whom a personal identity keeps from
     * signing in, with no permissions and its `refusal`, so that the member can read why and sign
     * out.
     */
    readonly identify: (
      secret: string,
    ) => Effect.Effect<Access, Unauthenticated | CredentialRefusal>;
    readonly link: Effect.Effect<string, SignInRateLimited | StoreFailed>;
    readonly consumeLink: (
      secret: string,
    ) => Effect.Effect<IssuedToken, SignInLinkInvalid | SignInRateLimited | EnrollmentRefusal>;
    readonly startWeb: (
      bootstrap: boolean,
    ) => Effect.Effect<
      { readonly state: Redacted.Redacted<string>; readonly url: string },
      GitHubSignInRefusal
    >;
    readonly finishWeb: (
      state: string,
      code: string,
    ) => Effect.Effect<
      IssuedToken,
      | SignInExpired
      | GitHubSignInRefusal
      | GitHubAuthorizationFailed
      | GitHubAuthorizationRefused
      | EnrollmentRefusal
    >;
    readonly startDevice: (name: TokenName) => Effect.Effect<
      {
        readonly id: Redacted.Redacted<string>;
        readonly userCode: string;
        readonly verificationUri: string;
        readonly interval: number;
      },
      GitHubSignInRefusal | GitHubAuthorizationFailed
    >;
    readonly pollDevice: (
      id: string,
    ) => Effect.Effect<
      Option.Option<IssuedToken>,
      | SignInExpired
      | PollTooSoon
      | GitHubSignInRefusal
      | GitHubAuthorizationFailed
      | GitHubAuthorizationRefused
      | EnrollmentRefusal
    >;
    readonly limit: (endpoint: string) => Effect.Effect<void, SignInRateLimited>;
    readonly signOut: (secret: string) => Effect.Effect<void, Unauthenticated | CredentialRefusal>;
    /**
     * Returns the current access of the credential with which `member` posted a message: the
     * member's grants, intersected with a device token's scopes and limited by its operation
     * ceiling. Fails with `auth.posting_credential_revoked` when the member was removed or the
     * token was revoked or expired.
     */
    readonly postingAccess: (
      member: GitHubUserId,
      credential: PostingCredential,
    ) => Effect.Effect<PostingAccess, CredentialRefusal>;
    /**
     * Returns a read-only credential for a supervisor turn in `scope` until the scope of the
     * returned effect closes. At each request it has `read` on `scope` if the posting access
     * permits it, and the posting token's operation ceiling. It lives only in this process; the
     * auth guard and the route policy refuse it outside the operator group and on operations
     * that need more than `read`.
     */
    readonly turnCredential: (
      member: GitHubUserId,
      scope: AccessScope,
      credential: PostingCredential,
    ) => Effect.Effect<Redacted.Redacted<string>, never, Scope.Scope>;
    /**
     * Returns a credential that runs one allowed call of a supervisor turn as `member` until the
     * scope of the returned effect closes. At each request it has the current access of
     * `credential`, within `ceiling`, and can call only `operation`, if the credential's own
     * operation ceiling admits it, and, through the operations route, only `pluginOperation`, if
     * the credential has no operation ceiling or lists it. It lives only in this process; the auth
     * guard refuses it outside the operator group.
     */
    readonly callCredential: (
      member: GitHubUserId,
      credential: PostingCredential,
      ceiling: ReadonlyArray<PermissionGrant>,
      operation: OperationId,
      pluginOperation?: OperationName,
    ) => Effect.Effect<Redacted.Redacted<string>, never, Scope.Scope>;
  }
>()("@usine/server/auth/authentication") {}

export const authenticationLayer = (options: {
  readonly origin: UiOrigin;
  readonly origins: ReadonlyArray<UiOrigin>;
  readonly localToken: Redacted.Redacted<string>;
  readonly trustedProxies: ReadonlyArray<IpNetwork.IpNetwork>;
}) =>
  Layer.effect(
    Authentication,
    Effect.gen(function* () {
      const store = yield* AuthStore;
      const random = yield* SecureRandom.SecureRandom;
      const access = yield* MemberAccess;
      const github = yield* GitHubSignIn;
      const links = new Map<
        TokenHash,
        { readonly expires: number; readonly memberId: Option.Option<GitHubUserId> }
      >();
      const bootstrapSessions = new Map<TokenHash, number>();
      const states = new Map<TokenHash, WebState>();
      const devices = new Map<TokenHash, DeviceState>();
      const clientLimits = new Map<string, LimitWindow>();
      const instanceLimits = new Map<string, LimitWindow>();
      const turnCredentials = new Map<
        TokenHash,
        {
          readonly member: GitHubUserId;
          readonly scope: AccessScope;
          readonly credential: PostingCredential;
        }
      >();
      const callCredentials = new Map<
        TokenHash,
        {
          readonly member: GitHubUserId;
          readonly credential: PostingCredential;
          readonly ceiling: ReadonlyArray<PermissionGrant>;
          readonly operation: OperationId;
          readonly pluginOperation: Option.Option<OperationName>;
        }
      >();
      const sole = yield* Ref.make(Option.none<GitHubUser>());
      const localHash = options.localToken.pipe(Redacted.value, secretHash);
      const csrf = (secret: string) => secretHash(`csrf:${secret}`);
      const callback = `${options.origin}/api/auth/callback`;
      const prune = (now: number) => {
        for (const [key, link] of links) if (link.expires <= now) links.delete(key);
        for (const [key, expires] of bootstrapSessions)
          if (expires <= now) bootstrapSessions.delete(key);
        for (const [key, value] of states) if (value.expires <= now) states.delete(key);
        for (const windows of [clientLimits, instanceLimits])
          for (const [key, window] of windows) if (window.until <= now) windows.delete(key);
        for (const [key, value] of devices)
          if (value.expires <= now) {
            Redacted.wipeUnsafe(value.code);
            devices.delete(key);
          }
      };
      const issue = Effect.fn("Authentication.issue")(function* (
        member: Member,
        kind: InstanceToken["kind"],
        name: TokenName,
        requested: Option.Option<TokenRequest> = Option.none(),
      ) {
        yield* Effect.annotateCurrentSpan({ memberId: member.id, kind });
        const secret = randomSecret();
        const now = yield* Clock.currentTimeMillis;
        const tokenId = yield* random.uuidV4();
        const token = InstanceToken.make({
          id: TokenId.make(tokenId),
          memberId: member.id,
          hash: secret.pipe(Redacted.value, secretHash),
          name,
          scopes:
            kind === "session"
              ? []
              : yield* Option.match(requested, {
                  onNone: () => access.permissions(member.id),
                  onSome: ({ scopes }) => Effect.succeed(scopes),
                }),
          kind,
          createdAt: now,
          lastUsedAt: now,
          expiresAt:
            kind === "session"
              ? now + SESSION_LIFETIME
              : Option.getOrElse(
                  Option.flatMap(requested, ({ expiresAt }) => expiresAt),
                  () => NO_EXPIRY,
                ),
          operations: Option.flatMap(requested, ({ operations }) => operations),
          pluginOperations: Option.match(requested, {
            onNone: () => [],
            onSome: ({ pluginOperations }) => pluginOperations ?? [],
          }),
        });
        yield* store.issue(token);
        yield* Effect.logInfo("Instance token issued", {
          memberId: member.id,
          tokenId: token.id,
          kind,
          operationCeiling: Option.isSome(token.operations),
          pluginOperations: token.pluginOperations.length,
          expires: token.expiresAt !== NO_EXPIRY,
        });
        return { secret, csrf: secret.pipe(Redacted.value, csrf) };
      });
      const memberFor = Effect.fn("Authentication.memberFor")(function* (
        user: GitHubUser,
        bootstrap: boolean,
      ) {
        yield* Effect.annotateCurrentSpan({ githubUserId: user.id, bootstrap });
        const members = yield* store.members;
        const member = members.find((entry) => entry.id === user.id);
        if (member !== undefined) return yield* store.rename(user);
        if (bootstrap && members.length === 0) {
          const first = Member.make({
            ...user,
            addedAt: yield* Clock.currentTimeMillis,
            addedBy: user.login,
          });
          yield* access.enroll(first);
          bootstrapSessions.clear();
          return first;
        }
        yield* Effect.logWarning("GitHub sign-in refused for a non-member", {
          githubUserId: user.id,
        });
        return yield* apiError(NotAMember, {});
      });
      /**
       * Returns why `member` can't sign in while another account is the only one that can, or
       * `None`.
       */
      const refusalOf = Effect.fn("Authentication.refusalOf")(function* (member: GitHubUserId) {
        yield* Effect.annotateCurrentSpan({ memberId: member });
        const only = yield* Ref.get(sole);
        if (Option.isNone(only) || only.value.id === member)
          return Option.none<PersonalIdentityOnly>();
        const { login } = only.value;
        // A refused browser keeps polling its session, so each refusal logs at debug.
        yield* Effect.logDebug("Refused a member other than the account of the personal identity", {
          memberId: member,
          login,
        });
        return Option.some(apiError(PersonalIdentityOnly, { login }));
      });
      /** Refuses GitHub web and device sign-in while an account is the only one that can sign in. */
      const refuseGitHubSignIn = Effect.fn("Authentication.refuseGitHubSignIn")(function* () {
        const only = yield* Ref.get(sole);
        if (Option.isNone(only)) return;
        const { id, login } = only.value;
        yield* Effect.annotateCurrentSpan({ memberId: id, login });
        yield* Effect.logDebug(
          "Refused GitHub sign-in while the instance acts as a personal identity",
          { login },
        );
        return yield* apiError(GitHubSignInOff, { login });
      });
      const postingAccess = Effect.fn("Authentication.postingAccess")(function* (
        memberId: GitHubUserId,
        credential: PostingCredential,
      ) {
        yield* Effect.annotateCurrentSpan({ memberId, credential: credential._tag });
        const refusal = yield* refusalOf(memberId);
        if (Option.isSome(refusal)) return yield* refusal.value;
        const member = (yield* store.members).find(({ id }) => id === memberId);
        if (member === undefined) {
          yield* Effect.logWarning("Posting access refused: the member was removed", { memberId });
          return yield* apiError(PostingCredentialRevoked, { credential: "member" });
        }
        const grants = yield* access.permissions(member.id);
        if (credential._tag === "PostedWithSession")
          return {
            member,
            permissions: grants,
            operations: Option.none(),
            pluginOperations: Option.none(),
          };
        const now = yield* Clock.currentTimeMillis;
        const token = (yield* store.tokens(member.id)).find(
          ({ id, kind, expiresAt }) =>
            id === credential.tokenId && kind === "device" && expiresAt > now,
        );
        if (token === undefined) {
          yield* Effect.logWarning("Posting access refused: the token was revoked or expired", {
            memberId,
          });
          return yield* apiError(PostingCredentialRevoked, { credential: "token" });
        }
        return {
          member,
          permissions: intersectPermissions(grants, token.scopes),
          operations: token.operations,
          pluginOperations: Option.some(token.pluginOperations),
        };
      });
      const identify = Effect.fn("Authentication.identify")(function* (secret: string) {
        const now = yield* Clock.currentTimeMillis;
        prune(now);
        const hash = secretHash(secret);
        if (hash === localHash || bootstrapSessions.has(hash)) {
          const member = Option.none<Member>();
          return {
            credential: hash === localHash ? ("local" as const) : ("bootstrap" as const),
            member,
            token: Option.none(),
            csrf: csrf(secret),
            permissions: hash === localHash ? administratorPermissions : [],
            operations: Option.none(),
            pluginOperations: Option.none(),
            refusal: Option.none(),
          };
        }
        const turn = turnCredentials.get(hash);
        if (turn !== undefined) {
          const posting = yield* postingAccess(turn.member, turn.credential);
          return {
            credential: "turn" as const,
            member: Option.some(posting.member),
            token: Option.none(),
            csrf: csrf(secret),
            permissions: turnGrants(turn.scope, posting.permissions),
            operations: posting.operations,
            pluginOperations: posting.pluginOperations,
            refusal: Option.none(),
          };
        }
        const call = callCredentials.get(hash);
        if (call !== undefined) {
          const posting = yield* postingAccess(call.member, call.credential);
          return {
            credential: "call" as const,
            member: Option.some(posting.member),
            token: Option.none(),
            csrf: csrf(secret),
            permissions: intersectPermissions(posting.permissions, call.ceiling),
            operations: Option.some(
              ceilingAdmits(posting.operations, call.operation) ? [call.operation] : [],
            ),
            pluginOperations: call.pluginOperation.pipe(
              Option.filter((name) => listsPluginOperation(posting.pluginOperations, name)),
              Option.toArray,
              Option.some,
            ),
            refusal: Option.none(),
          };
        }
        const found = yield* store.authenticate(hash, now);
        if (Option.isNone(found)) return yield* apiError(Unauthenticated, {});
        const { member, token } = found.value;
        yield* Effect.annotateCurrentSpan({
          memberId: member.id,
          tokenId: token.id,
          kind: token.kind,
        });
        const refusal = yield* refusalOf(member.id);
        if (Option.isSome(refusal))
          return {
            credential: "member" as const,
            member: Option.some(member),
            token: Option.some(token),
            csrf: csrf(secret),
            permissions: [],
            operations: Option.some([]),
            pluginOperations: Option.some([]),
            refusal,
          };
        const grants = yield* access.permissions(member.id);
        const permissions =
          token.kind === "session" ? grants : intersectPermissions(grants, token.scopes);
        yield* Effect.logDebug("Member permissions resolved", {
          memberId: member.id,
          tokenId: token.id,
          kind: token.kind,
          permissionCount: permissions.length,
        });
        return {
          credential: "member" as const,
          member: Option.some(member),
          token: Option.some(token),
          csrf: csrf(secret),
          permissions,
          operations: token.kind === "device" ? token.operations : Option.none(),
          pluginOperations:
            token.kind === "device" ? Option.some(token.pluginOperations) : Option.none(),
          refusal: Option.none<PersonalIdentityOnly>(),
        };
      });
      const authenticate = Effect.fn("Authentication.authenticate")(function* (secret: string) {
        const access = yield* identify(secret);
        if (Option.isSome(access.refusal)) return yield* access.refusal.value;
        return access;
      });
      // A caller with an operation ceiling cannot issue or widen a ceiling beyond its own.
      const narrowCeiling = Effect.fn("Authentication.narrowCeiling")(function* (
        caller: Access,
        requested: Option.Option<ReadonlyArray<OperationId>>,
      ) {
        if (Option.isNone(caller.operations)) return requested;
        const ceiling = caller.operations.value;
        if (
          Option.isSome(requested) &&
          requested.value.every((operation) => ceiling.includes(operation))
        )
          return requested;
        yield* Effect.logWarning("Token operations refused: they exceed the caller's ceiling", {
          memberId: Option.getOrUndefined(Option.map(caller.member, ({ id }) => id)),
        });
        return yield* apiError(OperationsExceeded, {});
      });
      /**
       * Refuses with `auth.operations_exceeded` a token list `listed` that holds an operation the
       * caller's device token doesn't list, kept names included; a caller that stands for its
       * member may list any.
       */
      const withinCallerList = Effect.fn("Authentication.withinCallerList")(function* (
        caller: Access,
        listed: ReadonlyArray<OperationName>,
      ) {
        const exceeding = listed.filter(
          (operation) => !listsPluginOperation(caller.pluginOperations, operation),
        );
        if (exceeding.length === 0) return;
        yield* Effect.logWarning(
          "Token plugin operations refused: they exceed the caller's token",
          {
            memberId: Option.getOrUndefined(Option.map(caller.member, ({ id }) => id)),
            exceeding: exceeding.join(", "),
          },
        );
        return yield* apiError(OperationsExceeded, {});
      });
      /**
       * Checks the plugin operations that a token lists: each one that `kept` doesn't hold must be
       * one of `declared`, whose permission the caller holds in some scope, and the caller's own
       * device token must list each one, kept names included. Returns the list without repeats.
       */
      const checkPluginOperations = Effect.fn("Authentication.checkPluginOperations")(function* (
        caller: Access,
        requested: ReadonlyArray<OperationName>,
        kept: ReadonlyArray<OperationName>,
        declared: DeclaredPluginOperations,
      ) {
        const listed = [...new Set(requested)];
        const added = listed.filter((operation) => !kept.includes(operation));
        const memberId = Option.getOrUndefined(Option.map(caller.member, ({ id }) => id));
        const unknown = added.filter((operation) => !declared.has(operation));
        if (unknown.length > 0) {
          yield* Effect.logWarning(
            "Token plugin operations refused: no loaded plugin declares them",
            {
              memberId,
              unknown: unknown.join(", "),
            },
          );
          return yield* apiError(UnknownPluginOperations, {
            operations: unknown.join(", "),
            count: unknown.length,
          });
        }
        const lacking = added.filter((operation) => {
          const permission = declared.get(operation);
          return permission === undefined || !permitsSomewhere(caller.permissions, permission);
        });
        if (lacking.length > 0) {
          yield* Effect.logWarning(
            "Token plugin operations refused: the caller lacks their permission",
            { memberId, lacking: lacking.join(", ") },
          );
          return yield* apiError(PluginOperationsExceeded, {
            operations: lacking.join(", "),
            count: lacking.length,
          });
        }
        yield* withinCallerList(caller, listed);
        return listed;
      });
      /** Refuses the `authentication` operation `endpoint` to a credential without a member. */
      const memberRequired = (endpoint: "createToken" | "setScopes") =>
        apiError(AccessDenied, {
          reason: "member_required",
          permission: "read",
          operation: `authentication.${endpoint}`,
          scope: "any",
          project: "",
        });
      const limit = Effect.fn("Authentication.limit")(function* (endpoint: string) {
        const now = yield* Clock.currentTimeMillis;
        prune(now);
        const request = yield* Effect.serviceOption(HttpServerRequest.HttpServerRequest);
        const resolved = Option.match(request, {
          onNone: ():
            | ClientAddress
            | { readonly address: string; readonly source: "in-process" } => ({
            address: "in-process",
            source: "in-process",
          }),
          onSome: (current) => clientAddress(current, options.trustedProxies),
        });
        const client = resolved.address;
        const source = resolved.source === "connection" ? resolved.reason : resolved.source;
        yield* Effect.annotateCurrentSpan({ endpoint, client, source });
        if (resolved.source === "connection" && resolved.forwardedFor !== undefined) {
          const forwardedFor = resolved.forwardedFor.slice(0, 200);
          if (resolved.reason === "unreadable-forwarded-entry")
            yield* Effect.logWarning(
              "A trusted proxy sent an X-Forwarded-For entry that isn't an IP address; counting sign-in requests against the proxy",
              { endpoint, client, forwardedFor },
            );
          else if (resolved.reason === "untrusted-peer")
            yield* Effect.logInfo(
              "Ignored X-Forwarded-For from a peer outside auth.trusted_proxies; counting sign-in requests against the peer",
              { endpoint, client, forwardedFor },
            );
        }
        const clientKey = `${endpoint} ${client}`;
        const clientWindow = clientLimits.get(clientKey) ?? { until: now + LIMIT_WINDOW, count: 0 };
        if (clientWindow.count >= CLIENT_LIMIT) {
          yield* Effect.logWarning("Sign-in rate limit reached for a client", {
            endpoint,
            client,
            source,
          });
          return yield* apiError(SignInRateLimited, {});
        }
        const instanceWindow = instanceLimits.get(endpoint) ?? {
          until: now + LIMIT_WINDOW,
          count: 0,
        };
        if (instanceWindow.count >= INSTANCE_LIMIT) {
          yield* Effect.logWarning("Instance-wide sign-in rate limit reached", {
            endpoint,
            client,
            source,
          });
          return yield* apiError(SignInRateLimited, {});
        }
        clientLimits.set(clientKey, { ...clientWindow, count: clientWindow.count + 1 });
        instanceLimits.set(endpoint, { ...instanceWindow, count: instanceWindow.count + 1 });
      });
      return Authentication.of({
        createToken: Effect.fn("Authentication.createToken")(function* (
          secret,
          request,
          declared = new Map(),
        ) {
          const caller = yield* authenticate(secret);
          if (Option.isNone(caller.member)) {
            yield* Effect.logWarning("Token creation refused for a non-member credential", {
              credential: caller.credential,
            });
            return yield* memberRequired("createToken");
          }
          yield* Effect.annotateCurrentSpan({ memberId: caller.member.value.id });
          if (Option.isSome(caller.token))
            yield* Effect.annotateCurrentSpan({ callerTokenId: caller.token.value.id });
          if (
            !request.scopes.every((grant) =>
              permits(caller.permissions, grant.permission, grant.scope),
            )
          ) {
            yield* Effect.logWarning("Token creation refused: scopes exceed caller permissions", {
              memberId: caller.member.value.id,
              requestedScopeCount: request.scopes.length,
            });
            return yield* apiError(ScopesExceeded, {});
          }
          const operations = yield* narrowCeiling(caller, request.operations);
          const pluginOperations = yield* checkPluginOperations(
            caller,
            request.pluginOperations ?? [],
            [],
            declared,
          );
          const now = yield* Clock.currentTimeMillis;
          if (Option.exists(request.expiresAt, (expiresAt) => expiresAt <= now)) {
            yield* Effect.logWarning("Token creation refused: expiry is not in the future", {
              memberId: caller.member.value.id,
            });
            return yield* apiError(ExpiryInPast, {});
          }
          // A device token can't issue a token that outlives it.
          const callerExpiry = deviceExpiry(caller);
          if (
            Option.isSome(callerExpiry) &&
            !Option.exists(request.expiresAt, (expiresAt) => expiresAt <= callerExpiry.value)
          ) {
            yield* Effect.logWarning("Token creation refused: expiry exceeds the caller's", {
              memberId: caller.member.value.id,
            });
            return yield* apiError(ExpiryBeyondCaller, { action: "create" });
          }
          return yield* issue(
            caller.member.value,
            "device",
            request.name,
            Option.some({ ...request, operations, pluginOperations }),
          );
        }),
        setScopes: Effect.fn("Authentication.setScopes")(function* (
          secret,
          id,
          scopes,
          change,
          pluginChange = PluginOperationsChange.Keep(),
          declared = new Map(),
        ) {
          yield* Effect.annotateCurrentSpan({ tokenId: id });
          const caller = yield* authenticate(secret);
          if (Option.isNone(caller.member)) {
            yield* Effect.logWarning("Token scope change refused for a non-member credential", {
              credential: caller.credential,
              tokenId: id,
            });
            return yield* memberRequired("setScopes");
          }
          yield* Effect.annotateCurrentSpan({ memberId: caller.member.value.id });
          if (Option.isSome(caller.token))
            yield* Effect.annotateCurrentSpan({ callerTokenId: caller.token.value.id });
          const tokens = yield* store.tokens(caller.member.value.id);
          const current = tokens.find((token) => token.id === id);
          if (current?.kind === "session") {
            yield* Effect.logWarning("Scope change refused for a browser session", {
              memberId: caller.member.value.id,
              tokenId: id,
            });
            return yield* apiError(SessionScopesFixed, {});
          }
          if (
            !scopes.every((grant) => permits(caller.permissions, grant.permission, grant.scope))
          ) {
            yield* Effect.logWarning(
              "Token scope change refused: scopes exceed caller permissions",
              {
                memberId: caller.member.value.id,
                tokenId: id,
                requestedScopeCount: scopes.length,
              },
            );
            return yield* apiError(ScopesExceeded, {});
          }
          // The target's resulting ceiling must fit the caller's, including a ceiling the edit keeps.
          yield* OperationCeilingChange.$match(change, {
            Keep: () =>
              current === undefined ? Effect.void : narrowCeiling(caller, current.operations),
            Remove: () => narrowCeiling(caller, Option.none()),
            Replace: ({ operations }) => narrowCeiling(caller, Option.some(operations)),
          });
          const listed = yield* PluginOperationsChange.$match(pluginChange, {
            // The list the edit keeps must fit the caller's too, as the kept ceiling does.
            Keep: () =>
              current === undefined
                ? Effect.succeed(pluginChange)
                : withinCallerList(caller, current.pluginOperations).pipe(Effect.as(pluginChange)),
            Replace: ({ operations }) =>
              checkPluginOperations(
                caller,
                operations,
                current?.pluginOperations ?? [],
                declared,
              ).pipe(
                Effect.map((checked) => PluginOperationsChange.Replace({ operations: checked })),
              ),
          });
          // A device token can't give its permissions to a token that outlives it.
          const callerExpiry = deviceExpiry(caller);
          if (
            Option.isSome(callerExpiry) &&
            current !== undefined &&
            current.expiresAt > callerExpiry.value
          ) {
            yield* Effect.logWarning("Token scope change refused: target outlives the caller", {
              memberId: caller.member.value.id,
              tokenId: id,
            });
            return yield* apiError(ExpiryBeyondCaller, { action: "set_scopes" });
          }
          yield* store.setScopes(caller.member.value.id, id, scopes, change, listed);
        }),
        removeMember: Effect.fn("Authentication.removeMember")(function* (id) {
          yield* Effect.annotateCurrentSpan({ memberId: id });
          const only = yield* Ref.get(sole);
          if (Option.isSome(only) && only.value.id === id) {
            const { login } = only.value;
            yield* Effect.logWarning("Refused to remove the account of the personal identity", {
              memberId: id,
              login,
            });
            return yield* apiError(PersonalIdentityMembers, { login, action: "remove" });
          }
          yield* access.remove(id);
        }),
        soleMember: Ref.get(sole),
        setSoleMember: Effect.fn("Authentication.setSoleMember")(function* (user) {
          if (Option.isSome(user)) {
            const { id, login } = user.value;
            yield* Effect.annotateCurrentSpan({ memberId: id, login });
            yield* access.admitPersonalIdentity(user.value);
            // A setup session has no member, so it would outlive the rule.
            bootstrapSessions.clear();
            yield* Effect.logInfo(
              "Only the GitHub account of the personal identity can sign in, with the one-time link",
              { memberId: id, login },
            );
          } else yield* Effect.logDebug("Every member can sign in");
          yield* Ref.set(sole, user);
        }),
        soleMemberSession: Effect.gen(function* () {
          const only = yield* Ref.get(sole);
          if (Option.isNone(only)) return yield* apiError(NoPersonalIdentity, {});
          const { id, login } = only.value;
          yield* Effect.annotateCurrentSpan({ memberId: id, login });
          const member = (yield* store.members).find((entry) => entry.id === id);
          if (member === undefined) return yield* apiError(NotAMember, {});
          yield* Effect.logInfo("Opened a session for the account of the personal identity", {
            memberId: id,
            login,
          });
          return yield* issue(member, "session", TokenName.make("Browser"));
        }).pipe(Effect.withSpan("Authentication.soleMemberSession")),
        origin: options.origin,
        origins: [options.origin, ...options.origins],
        githubAvailable: Effect.flatMap(Ref.get(sole), (only) =>
          Option.isSome(only) ? Effect.succeed(false) : github.available,
        ),
        authenticate,
        identify,
        limit,
        link: Effect.gen(function* () {
          yield* limit("link");
          const secret = randomSecret();
          const only = yield* Ref.get(sole);
          links.set(secret.pipe(Redacted.value, secretHash), {
            expires: (yield* Clock.currentTimeMillis) + TEN_MINUTES,
            memberId: Option.isSome(only)
              ? Option.some(only.value.id)
              : Option.fromUndefinedOr((yield* store.members)[0]?.id),
          });
          yield* Effect.logInfo("One-time sign-in link issued");
          return `${options.origin}/sign-in#link=${Redacted.value(secret)}`;
        }),
        consumeLink: Effect.fn("Authentication.consumeLink")(function* (secret) {
          const hash = secretHash(secret);
          const link = links.get(hash);
          links.delete(hash);
          if (link === undefined || link.expires <= (yield* Clock.currentTimeMillis)) {
            yield* limit("invalid-consume-link");
            return yield* apiError(SignInLinkInvalid, { reason: "expired" });
          }
          const members = yield* store.members;
          if (Option.isSome(link.memberId)) {
            const memberId = link.memberId.value;
            const member = members.find((entry) => entry.id === memberId);
            if (member === undefined)
              return yield* apiError(SignInLinkInvalid, { reason: "member_removed" });
            return yield* issue(member, "session", TokenName.make("Browser"));
          }
          if (members.length > 0) return yield* apiError(SetupCompleted, {});
          const session = randomSecret();
          bootstrapSessions.set(
            session.pipe(Redacted.value, secretHash),
            (yield* Clock.currentTimeMillis) + SESSION_LIFETIME,
          );
          yield* Effect.logInfo("Setup session opened with a one-time link");
          return { secret: session, csrf: session.pipe(Redacted.value, csrf) };
        }),
        startWeb: Effect.fn("Authentication.startWeb")(function* (bootstrap) {
          yield* limit("web");
          yield* refuseGitHubSignIn();
          const state = randomSecret();
          const url = yield* github.authorizeUrl(Redacted.value(state), callback);
          states.set(state.pipe(Redacted.value, secretHash), {
            expires: (yield* Clock.currentTimeMillis) + TEN_MINUTES,
            bootstrap,
          });
          return { state, url };
        }),
        finishWeb: Effect.fn("Authentication.finishWeb")(function* (state, code) {
          const hash = secretHash(state);
          const pending = states.get(hash);
          if (pending === undefined || pending.expires <= (yield* Clock.currentTimeMillis)) {
            yield* limit("invalid-callback");
            return yield* apiError(SignInExpired, { flow: "web" });
          }
          yield* limit("callback");
          states.delete(hash);
          yield* refuseGitHubSignIn();
          const user = yield* github.web(code, callback);
          const member = yield* memberFor(user, pending.bootstrap);
          return yield* issue(member, "session", TokenName.make("Browser"));
        }),
        startDevice: Effect.fn("Authentication.startDevice")(function* (name) {
          yield* limit("device");
          yield* refuseGitHubSignIn();
          const response = yield* github.device;
          const id = randomSecret();
          const now = yield* Clock.currentTimeMillis;
          devices.set(id.pipe(Redacted.value, secretHash), {
            expires: now + response.expires_in * 1000,
            code: response.device_code,
            nextPoll: now + response.interval * 1000,
            interval: response.interval,
            name,
          });
          return {
            id,
            userCode: response.user_code,
            verificationUri: response.verification_uri,
            interval: response.interval,
          };
        }),
        pollDevice: Effect.fn("Authentication.pollDevice")(function* (id) {
          const hash = secretHash(id);
          const state = devices.get(hash);
          if (state === undefined || state.expires <= (yield* Clock.currentTimeMillis)) {
            yield* limit("invalid-device-poll");
            return yield* apiError(SignInExpired, { flow: "device" });
          }
          const now = yield* Clock.currentTimeMillis;
          if (state.nextPoll > now) return yield* apiError(PollTooSoon, {});
          yield* limit("device-poll");
          devices.delete(hash);
          yield* refuseGitHubSignIn().pipe(
            Effect.tapError(() => Effect.sync(() => Redacted.wipeUnsafe(state.code))),
          );
          const user = yield* github.poll(state.code).pipe(
            Effect.tapError((error) => {
              if (error.code === "auth.poll_too_soon")
                devices.set(hash, {
                  ...state,
                  interval: state.interval + 5,
                  nextPoll: now + (state.interval + 5) * 1000,
                });
              else Redacted.wipeUnsafe(state.code);
              return Effect.void;
            }),
          );
          if (Option.isNone(user)) {
            devices.set(hash, { ...state, nextPoll: now + state.interval * 1000 });
            return Option.none();
          }
          Redacted.wipeUnsafe(state.code);
          const member = yield* memberFor(user.value, false);
          const token = yield* issue(member, "device", state.name);
          return Option.some(token);
        }),
        postingAccess,
        turnCredential: (member, scope, credential) =>
          Effect.acquireRelease(
            Effect.sync(() => {
              const secret = randomSecret();
              turnCredentials.set(secret.pipe(Redacted.value, secretHash), {
                member,
                scope,
                credential,
              });
              return secret;
            }),
            (secret) =>
              Effect.sync(() => {
                turnCredentials.delete(secret.pipe(Redacted.value, secretHash));
                Redacted.wipeUnsafe(secret);
              }),
          ),
        callCredential: (member, credential, ceiling, operation, pluginOperation) =>
          Effect.acquireRelease(
            Effect.sync(() => {
              const secret = randomSecret();
              callCredentials.set(secret.pipe(Redacted.value, secretHash), {
                member,
                credential,
                ceiling,
                operation,
                pluginOperation: Option.fromUndefinedOr(pluginOperation),
              });
              return secret;
            }),
            (secret) =>
              Effect.sync(() => {
                callCredentials.delete(secret.pipe(Redacted.value, secretHash));
                Redacted.wipeUnsafe(secret);
              }),
          ),
        signOut: Effect.fn("Authentication.signOut")(function* (secret) {
          // A member whom a personal identity refuses can still sign out.
          const access = yield* identify(secret);
          bootstrapSessions.delete(secretHash(secret));
          if (Option.isSome(access.token))
            yield* store.revoke(access.token.value.memberId, access.token.value.id);
          yield* Effect.logInfo("Session signed out");
        }),
      });
    }),
  );

export const seedOperator = Effect.fn("Authentication.seedOperator")(function* (
  login: Option.Option<OperatorLogin>,
) {
  const store = yield* AuthStore;
  if ((yield* store.members).length > 0 || Option.isNone(login)) {
    yield* Effect.logDebug(
      "Operator enrollment skipped: members exist or no operator is configured",
    );
    return;
  }
  yield* Effect.annotateCurrentSpan({ login: login.value });
  const github = yield* GitHubSignIn;
  const user = yield* github.lookup(login.value).pipe(
    Effect.asSome,
    Effect.catch((error) =>
      Effect.logWarning("Operator enrollment deferred until the next start", {
        login: login.value,
        code: error.code,
      }).pipe(Effect.as(Option.none())),
    ),
  );
  if (Option.isNone(user)) return;
  yield* (yield* MemberAccess).enroll(
    Member.make({
      ...user.value,
      addedBy: user.value.login,
      addedAt: yield* Clock.currentTimeMillis,
    }),
  );
});

/**
 * Enrolls the members of a start. With the GitHub App, it removes what a personal identity added
 * before, then enrolls the configured `operator` when there are no members. With a personal
 * identity, it enrolls nobody: the runtime admits the token's account once the identity builds.
 */
export const enrollAtStart = Effect.fn("Authentication.enrollAtStart")(function* (
  config: Pick<UsineConfig, "github" | "operator">,
) {
  yield* Effect.annotateCurrentSpan({ identity: config.github.identity });
  if (config.github.identity === "personal") {
    yield* Effect.logDebug(
      "Operator enrollment skipped: the account of the personal identity is enrolled once the identity builds",
    );
    return;
  }
  yield* (yield* MemberAccess).releasePersonalIdentity;
  yield* seedOperator(config.operator);
});
