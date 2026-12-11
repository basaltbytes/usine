import { InstanceScope, Permission, type PermissionGrant, permits } from "@usine/core/access";
import {
  type OperationRequirement,
  type StandingGrant,
  WritePermission,
} from "@usine/core/permission-request";
import { Option, Schema } from "effect";
import { configurationDeclarations } from "../configuration/declarations.ts";
import { writeDeclarations } from "./declarations.ts";

/** The permission that an operation of the operator group needs at least, or `public` for none. */
export const MinimumPermission = Schema.Literals(["public", ...Permission.literals]);
export type MinimumPermission = typeof MinimumPermission.Type;

/**
 * Whether `grants` can call an operation whose minimum permission is `permission` in some scope:
 * always for `public`, for an instance admin, and otherwise for a grant of that permission on any
 * scope. The operation checks its target's scope when it runs.
 */
export const permitsSomewhere = (
  grants: ReadonlyArray<PermissionGrant>,
  permission: MinimumPermission,
) =>
  permission === "public" ||
  permits(grants, "admin", InstanceScope.make()) ||
  grants.some((grant) => grant.permission === permission);

/**
 * Whether an operation whose minimum permission is `permission` needs more than `read`. A
 * supervisor turn's credential can't call such an operation; the turn requests the call instead.
 */
export const needsMoreThanRead = (permission: MinimumPermission): permission is WritePermission =>
  Schema.is(WritePermission)(permission);

/** The operations that need more than `read` and whose declaration allows a standing grant. */
const grantableOperations: ReadonlySet<string> = new Set(
  Object.entries({ ...writeDeclarations, ...configurationDeclarations }).flatMap(
    ([operation, { grantable }]) => (grantable ? [operation] : []),
  ),
);

/**
 * Whether a standing grant can cover `call`: a call in a project of an operation whose declaration
 * allows a grant. A stored call of an operation that no longer exists is never grantable.
 */
export const isGrantable = (call: OperationRequirement): boolean =>
  call.scope._tag === "Project" && grantableOperations.has(call.operation);

/**
 * Whether `grant` covers `call`: a standing grant can cover the call, and the grant isn't revoked
 * and has the call's operation, permission, and project.
 */
export const covers = (grant: StandingGrant, call: OperationRequirement): boolean =>
  isGrantable(call) &&
  Option.isNone(grant.revoked) &&
  grant.operation === call.operation &&
  grant.permission === call.permission &&
  call.scope._tag === "Project" &&
  call.scope.project === grant.project;
