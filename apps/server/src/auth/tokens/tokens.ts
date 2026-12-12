import { type Permission, permits, type PermissionGrant } from "@usine/core/access";
import type { OperationName } from "@usine/core/plugin";
import { permitsSomewhere } from "@usine/orchestrator/operator/http";
import { Clock, Effect, Option } from "effect";
import {
  AccessDenied,
  ExpiryBeyondCaller,
  ExpiryInPast,
  OperationsExceeded,
  PluginOperationsExceeded,
  ScopesExceeded,
  SessionScopesFixed,
  UnknownPluginOperations,
} from "@usine/api/errors";
import { apiError } from "@usine/api/messages";
import {
  type InstanceToken,
  listsPluginOperation,
  type Member,
  NO_EXPIRY,
  OperationCeilingChange,
  type OperationId,
  PluginOperationsChange,
  type TokenName,
} from "../model.ts";

/** The kind of credential that authenticated a request. */
type CredentialKind = "local" | "bootstrap" | "member" | "turn" | "call";
/** What a credential that creates or edits a token may give: the limits of its own access. */
export interface TokenCaller {
  readonly credential: CredentialKind;
  readonly member: Option.Option<Member>;
  readonly token: Option.Option<InstanceToken>;
  readonly permissions: ReadonlyArray<PermissionGrant>;
  /** The operations a device token may call; `None` when the credential has no operation ceiling. */
  readonly operations: Option.Option<ReadonlyArray<OperationId>>;
  /**
   * The plugins' operations that a credential from a device token may call: the token's list,
   * whether or not it has an operation ceiling. `None` for a credential that stands for its
   * member, such as a browser session, which may call every operation its permissions allow.
   */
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
/** The expiry of a device token that has one; `None` for other credentials. */
const deviceExpiry = (caller: TokenCaller): Option.Option<number> =>
  Option.filter(
    caller.token,
    ({ kind, expiresAt }) => kind === "device" && expiresAt !== NO_EXPIRY,
  ).pipe(Option.map(({ expiresAt }) => expiresAt));
// A caller with an operation ceiling cannot issue or widen a ceiling beyond its own.
const narrowCeiling = Effect.fn("Authentication.narrowCeiling")(function* (
  caller: TokenCaller,
  requested: Option.Option<ReadonlyArray<OperationId>>,
) {
  if (Option.isNone(caller.operations)) return requested;
  const ceiling = caller.operations.value;
  if (Option.isSome(requested) && requested.value.every((operation) => ceiling.includes(operation)))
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
  caller: TokenCaller,
  listed: ReadonlyArray<OperationName>,
) {
  const exceeding = listed.filter(
    (operation) => !listsPluginOperation(caller.pluginOperations, operation),
  );
  if (exceeding.length === 0) return;
  yield* Effect.logWarning("Token plugin operations refused: they exceed the caller's token", {
    memberId: Option.getOrUndefined(Option.map(caller.member, ({ id }) => id)),
    exceeding: exceeding.join(", "),
  });
  return yield* apiError(OperationsExceeded, {});
});
/**
 * Checks the plugin operations that a token lists: each one that `kept` doesn't hold must be
 * one of `declared`, whose permission the caller holds in some scope, and the caller's own
 * device token must list each one, kept names included. Returns the list without repeats.
 */
const checkPluginOperations = Effect.fn("Authentication.checkPluginOperations")(function* (
  caller: TokenCaller,
  requested: ReadonlyArray<OperationName>,
  kept: ReadonlyArray<OperationName>,
  declared: DeclaredPluginOperations,
) {
  const listed = [...new Set(requested)];
  const added = listed.filter((operation) => !kept.includes(operation));
  const memberId = Option.getOrUndefined(Option.map(caller.member, ({ id }) => id));
  const unknown = added.filter((operation) => !declared.has(operation));
  if (unknown.length > 0) {
    yield* Effect.logWarning("Token plugin operations refused: no loaded plugin declares them", {
      memberId,
      unknown: unknown.join(", "),
    });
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
    yield* Effect.logWarning("Token plugin operations refused: the caller lacks their permission", {
      memberId,
      lacking: lacking.join(", "),
    });
    return yield* apiError(PluginOperationsExceeded, {
      operations: lacking.join(", "),
      count: lacking.length,
    });
  }
  yield* withinCallerList(caller, listed);
  return listed;
});
/** The member of `caller`; a credential without a member can't create or edit a token. */
export const requireMember = Effect.fn("Authentication.requireMember")(function* (
  caller: TokenCaller,
  endpoint: "createToken" | "setScopes",
) {
  if (Option.isNone(caller.member)) {
    yield* Effect.logWarning("Token change refused for a non-member credential", {
      credential: caller.credential,
      endpoint,
    });
    return yield* apiError(AccessDenied, {
      reason: "member_required",
      permission: "read",
      operation: `authentication.${endpoint}`,
      scope: "any",
      project: "",
    });
  }
  yield* Effect.annotateCurrentSpan({ memberId: caller.member.value.id });
  if (Option.isSome(caller.token))
    yield* Effect.annotateCurrentSpan({ callerTokenId: caller.token.value.id });
  return caller.member.value;
});

export const checkExpiry = Effect.fn("Authentication.checkExpiry")(function* (
  expiry: Option.Option<number>,
) {
  if (Option.isNone(expiry)) return;
  if (expiry.value <= (yield* Clock.currentTimeMillis)) {
    yield* Effect.logWarning("Token creation refused: expiry is not in the future");
    return yield* apiError(ExpiryInPast, {});
  }
});

/**
 * Checks that `caller` may create the device token of `request`: its scopes, operation ceiling,
 * plugin operations, and expiry fit the caller's own. Returns the member and the request with its
 * ceiling and its plugin operations as the token stores them.
 */
export const checkTokenRequest = Effect.fn("Authentication.checkTokenRequest")(function* (
  caller: TokenCaller,
  request: TokenRequest,
  declared: DeclaredPluginOperations,
) {
  const member = yield* requireMember(caller, "createToken");
  if (
    !request.scopes.every((grant) => permits(caller.permissions, grant.permission, grant.scope))
  ) {
    yield* Effect.logWarning("Token creation refused: scopes exceed caller permissions", {
      memberId: member.id,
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
  yield* checkExpiry(request.expiresAt).pipe(Effect.annotateLogs({ memberId: member.id }));
  // A device token can't issue a token that outlives it.
  const callerExpiry = deviceExpiry(caller);
  if (
    Option.isSome(callerExpiry) &&
    !Option.exists(request.expiresAt, (expiresAt) => expiresAt <= callerExpiry.value)
  ) {
    yield* Effect.logWarning("Token creation refused: expiry exceeds the caller's", {
      memberId: member.id,
    });
    return yield* apiError(ExpiryBeyondCaller, { action: "create" });
  }
  return { member, request: { ...request, operations, pluginOperations } };
});

/**
 * Checks that `caller` may give `current`, one of its member's tokens, `scopes`, and apply
 * `change` to its ceiling and `pluginChange` to its plugin operations: the resulting scopes,
 * ceiling, and list must fit the caller's, including what the edit keeps. Returns the change of
 * the plugin operations as the store applies it. The caller annotates its log lines with the
 * member and the token.
 */
export const checkScopeEdit = Effect.fn("Authentication.checkScopeEdit")(function* (
  caller: TokenCaller,
  current: InstanceToken | undefined,
  scopes: ReadonlyArray<PermissionGrant>,
  change: OperationCeilingChange,
  pluginChange: PluginOperationsChange,
  declared: DeclaredPluginOperations,
) {
  if (current?.kind === "session") {
    yield* Effect.logWarning("Scope change refused for a browser session");
    return yield* apiError(SessionScopesFixed, {});
  }
  if (!scopes.every((grant) => permits(caller.permissions, grant.permission, grant.scope))) {
    yield* Effect.logWarning("Token scope change refused: scopes exceed caller permissions", {
      requestedScopeCount: scopes.length,
    });
    return yield* apiError(ScopesExceeded, {});
  }
  // The target's resulting ceiling must fit the caller's, including a ceiling the edit keeps.
  yield* OperationCeilingChange.$match(change, {
    Keep: () => (current === undefined ? Effect.void : narrowCeiling(caller, current.operations)),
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
      checkPluginOperations(caller, operations, current?.pluginOperations ?? [], declared).pipe(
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
    yield* Effect.logWarning("Token scope change refused: target outlives the caller");
    return yield* apiError(ExpiryBeyondCaller, { action: "set_scopes" });
  }
  return listed;
});
