import { Permission } from "@usine/core/access";
import { Schema } from "effect";
import { ApiError } from "./api-error.ts";

// Shared: every operator endpoint can answer these.

/** The credential may not call the operation. */
export class AccessDenied extends ApiError<AccessDenied>()("access.denied", 403, {
  /**
   * `permission` when the member lacks `permission` on the operation's scope, `supervisor_turn`
   * for a supervisor turn's read-only credential, `operator_api_only` for a supervisor credential
   * outside the operator API, `token_ceiling` for a token whose operation ceiling leaves the
   * operation out, `member_required` for a credential without a member, `local` for an operation
   * that only the local admin token calls, `setup_incomplete` for the setup session outside setup,
   * `browser_session_required` for a device token that manages tokens, `full_access_required` for
   * a token with less access than its member that uses their computer, and `personal_identity` for
   * a member whom the instance's personal identity keeps from signing in.
   */
  reason: Schema.Literals([
    "permission",
    "supervisor_turn",
    "operator_api_only",
    "token_ceiling",
    "member_required",
    "local",
    "setup_incomplete",
    "browser_session_required",
    "full_access_required",
    "personal_identity",
  ]),
  permission: Permission,
  /** The operation ID, such as `operator.approve`. */
  operation: Schema.String,
  /**
   * Where the member lacks `permission`: on the project `project`, on the instance, or `any` when
   * the refusal doesn't name a scope.
   */
  scope: Schema.Literals(["project", "instance", "any"]),
  /** The project of a `project` scope, and `""` for the others. */
  project: Schema.String,
}) {}

/** A part of the request doesn't decode. */
export class RequestInvalid extends ApiError<RequestInvalid>()("request.invalid", 400, {
  part: Schema.Literals(["path", "query", "headers", "body"]),
  /** What the decoder refused, as it reports it. */
  issue: Schema.String,
}) {}

/** The request carries no valid credential. */
export class Unauthenticated extends ApiError<Unauthenticated>()("auth.unauthenticated", 401, {}) {}

/** A browser request from another origin, or a session write without its CSRF token. */
export class CrossSiteRequest extends ApiError<CrossSiteRequest>()("auth.cross_site_request", 403, {
  reason: Schema.Literals(["origin", "method", "headers", "csrf"]),
}) {}

/** The request's `X-Usine-Api-Version` names an incompatible contract or release. */
export class VersionMismatch extends ApiError<VersionMismatch>()("api.version_mismatch", 426, {
  /** The server's release, such as `0.14.0`. */
  server: Schema.String,
  /** The version that the request's header names. */
  client: Schema.String,
}) {}

/**
 * The errors that the middleware of the operator groups, and of the sign-in, setup, and provider
 * groups, answers for any endpoint.
 */
export const sharedErrors = [
  AccessDenied,
  RequestInvalid,
  Unauthenticated,
  CrossSiteRequest,
  VersionMismatch,
] as const;
