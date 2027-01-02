import { Schema } from "effect";
import { ApiError } from "./api-error.ts";

export class AppRequestUnknown extends ApiError<AppRequestUnknown>()(
  "auth.app_request_unknown",
  404,
  {},
) {}
export class AppReturnRefused extends ApiError<AppReturnRefused>()(
  "auth.app_return_refused",
  400,
  {},
) {}
export class AppCodeRefused extends ApiError<AppCodeRefused>()("auth.app_code_refused", 401, {}) {}
export class AppRequestLimit extends ApiError<AppRequestLimit>()(
  "auth.app_request_limit",
  429,
  {},
) {}
export class DeviceRequestLimit extends ApiError<DeviceRequestLimit>()(
  "auth.device_request_limit",
  429,
  {},
) {}
// auth: sign-in, sessions, tokens, and members.

/** Operation IDs of a token's ceiling that the published API doesn't have, comma-separated. */
export class UnknownOperations extends ApiError<UnknownOperations>()(
  "auth.unknown_operations",
  400,
  { operations: Schema.String, count: Schema.Int },
) {}

/**
 * Plugin operations of a token's list that no loaded plugin declares, comma-separated. The core's
 * operations are never listed: a token admits one through the ID of its typed endpoint.
 */
export class UnknownPluginOperations extends ApiError<UnknownPluginOperations>()(
  "auth.unknown_plugin_operations",
  400,
  { operations: Schema.String, count: Schema.Int },
) {}

/** Plugin operations of a token's list whose permission the member holds in no scope. */
export class PluginOperationsExceeded extends ApiError<PluginOperationsExceeded>()(
  "auth.plugin_operations_exceeded",
  403,
  { operations: Schema.String, count: Schema.Int },
) {}

/** A GitHub sign-in callback whose state doesn't match the browser's. */
export class SignInUnverified extends ApiError<SignInUnverified>()(
  "auth.sign_in_unverified",
  400,
  {},
) {}

/** The GitHub sign-in, on the web or for a device, expired or was already completed. */
export class SignInExpired extends ApiError<SignInExpired>()("auth.sign_in_expired", 401, {
  flow: Schema.Literals(["web", "device"]),
}) {}

/**
 * A one-time sign-in link that expired or was already used, or whose member was removed since it
 * was issued. `signInLinkCommand` prints a new link in the instance folder.
 */
export class SignInLinkInvalid extends ApiError<SignInLinkInvalid>()("auth.link_invalid", 401, {
  reason: Schema.Literals(["expired", "member_removed"]),
  signInLinkCommand: Schema.String,
}) {}

/** The instance has members, so the first enrollment of setup is over. */
export class SetupCompleted extends ApiError<SetupCompleted>()("auth.setup_completed", 409, {}) {}

/** Too many sign-in requests from the client, or to the instance, in the last minute. */
export class SignInRateLimited extends ApiError<SignInRateLimited>()(
  "auth.rate_limited",
  429,
  {},
) {}

/** A device sign-in polled again before its interval. */
export class PollTooSoon extends ApiError<PollTooSoon>()("auth.poll_too_soon", 429, {}) {}

/** GitHub sign-in is off while the instance acts on GitHub as the personal identity `login`. */
export class GitHubSignInOff extends ApiError<GitHubSignInOff>()("auth.github_sign_in_off", 403, {
  login: Schema.String,
}) {}

/** The instance has no usable GitHub client ID and secret for sign-in. */
export class GitHubSignInUnavailable extends ApiError<GitHubSignInUnavailable>()(
  "auth.github_sign_in_unavailable",
  503,
  {
    reason: Schema.Literals(["invalid_configuration", "unreadable_credentials", "not_configured"]),
  },
) {}

/** A request to GitHub for sign-in, or to look up an account, failed or timed out. */
export class GitHubAuthorizationFailed extends ApiError<GitHubAuthorizationFailed>()(
  "auth.github_failed",
  502,
  {},
) {}

/** GitHub refused the authorization of a web or device sign-in. */
export class GitHubAuthorizationRefused extends ApiError<GitHubAuthorizationRefused>()(
  "auth.github_refused",
  403,
  { flow: Schema.Literals(["web", "device"]) },
) {}

/** The GitHub account isn't a member of the instance. */
export class NotAMember extends ApiError<NotAMember>()("auth.not_a_member", 403, {}) {}

/**
 * The instance acts on GitHub as the personal identity `login`, so only that account can sign in.
 */
export class PersonalIdentityOnly extends ApiError<PersonalIdentityOnly>()(
  "auth.personal_identity_only",
  403,
  { login: Schema.String },
) {}

/** The member or the device token that posted a supervisor message is gone. */
export class PostingCredentialRevoked extends ApiError<PostingCredentialRevoked>()(
  "auth.posting_credential_revoked",
  403,
  { credential: Schema.Literals(["member", "token"]) },
) {}

/** A member with the account's ID or login exists already. */
export class MemberExists extends ApiError<MemberExists>()("auth.member_exists", 409, {
  login: Schema.String,
}) {}

/** Another member has the login. */
export class LoginTaken extends ApiError<LoginTaken>()("auth.login_taken", 409, {
  login: Schema.String,
}) {}

/** The member is the last instance admin. */
export class LastAdmin extends ApiError<LastAdmin>()("auth.last_admin", 409, {}) {}

/**
 * Members can't be added, and the account `login` can't be removed, while the instance acts on
 * GitHub as the personal identity `login`.
 */
export class PersonalIdentityMembers extends ApiError<PersonalIdentityMembers>()(
  "auth.personal_identity_members",
  409,
  { login: Schema.String, action: Schema.Literals(["add", "remove"]) },
) {}

/** The instance has no configuration yet, so it has no role bindings to grant. */
export class ConfigurationMissing extends ApiError<ConfigurationMissing>()(
  "auth.configuration_missing",
  503,
  {},
) {}

/** The token's scopes exceed the caller's permissions. */
export class ScopesExceeded extends ApiError<ScopesExceeded>()("auth.scopes_exceeded", 403, {}) {}

/** The token's operations exceed the operation ceiling of the caller's token. */
export class OperationsExceeded extends ApiError<OperationsExceeded>()(
  "auth.operations_exceeded",
  403,
  {},
) {}

/** The token's expiry isn't in the future. */
export class ExpiryInPast extends ApiError<ExpiryInPast>()("auth.expiry_in_past", 400, {}) {}

/**
 * The token to create, or whose scopes to set, would outlive the caller's device token.
 */
export class ExpiryBeyondCaller extends ApiError<ExpiryBeyondCaller>()(
  "auth.expiry_beyond_caller",
  403,
  { action: Schema.Literals(["create", "set_scopes"]) },
) {}

/** A browser session follows the member's role bindings, so its scopes can't be set. */
export class SessionScopesFixed extends ApiError<SessionScopesFixed>()(
  "auth.session_scopes_fixed",
  400,
  {},
) {}

/** The member has no token with the ID. */
export class TokenNotFound extends ApiError<TokenNotFound>()("auth.token_not_found", 404, {
  token: Schema.String,
}) {}

/** Every member can sign in, so setup opens no session for the account of a personal identity. */
export class NoPersonalIdentity extends ApiError<NoPersonalIdentity>()(
  "auth.no_personal_identity",
  409,
  {},
) {}

/** The errors of sign-in, sessions, tokens, and members. */
export const authErrors = [
  UnknownOperations,
  UnknownPluginOperations,
  PluginOperationsExceeded,
  AppRequestUnknown,
  AppReturnRefused,
  AppCodeRefused,
  AppRequestLimit,
  DeviceRequestLimit,
  SignInUnverified,
  SignInExpired,
  SignInLinkInvalid,
  SetupCompleted,
  SignInRateLimited,
  PollTooSoon,
  GitHubSignInOff,
  GitHubSignInUnavailable,
  GitHubAuthorizationFailed,
  GitHubAuthorizationRefused,
  NotAMember,
  PersonalIdentityOnly,
  PostingCredentialRevoked,
  MemberExists,
  LoginTaken,
  LastAdmin,
  PersonalIdentityMembers,
  ConfigurationMissing,
  ScopesExceeded,
  OperationsExceeded,
  ExpiryInPast,
  ExpiryBeyondCaller,
  SessionScopesFixed,
  TokenNotFound,
  NoPersonalIdentity,
] as const;
