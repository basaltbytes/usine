import { InstanceScope, Permission, type PermissionGrant, permits } from "@usine/core/access";
import {
  type OperationRequirement,
  type StandingGrant,
  WritePermission,
} from "@usine/core/permission-request";
import { Option, Record, Schema } from "effect";
import { configurationDeclarations } from "../configuration/declarations.ts";
import type { OperatorApi } from "@usine/api/operator";
import { writeDeclarations } from "./declarations.ts";

/** The permission that an operation of the operator group needs at least, or `public` for none. */
export const MinimumPermission = Schema.Literals(["public", ...Permission.literals]);
export type MinimumPermission = typeof MinimumPermission.Type;

type OperatorEndpoint = keyof typeof OperatorApi.groups.operator.endpoints;

/** What the declaration of every operation of the operator group states. */
interface Declaration {
  readonly permission: MinimumPermission;
}

/**
 * The declaration of an operation that a turn's credential calls itself. Its permission is at most
 * `read`, because a gated operation needs a resolution.
 */
interface ReadDeclaration extends Declaration {
  readonly permission: "public" | "read";
}

type ResolvedEndpoint = keyof typeof writeDeclarations | keyof typeof configurationDeclarations;

// An operation that needs no more than `read` checks its own target, or filters its result.
const read = { permission: "read" } as const;
const open = { permission: "public" } as const;

/** The declaration of each operation of the operator group that has no resolution. */
type ReadDeclarations = {
  readonly [K in Exclude<OperatorEndpoint, ResolvedEndpoint>]: ReadDeclaration;
};

const readDeclarations: ReadDeclarations = {
  serverVersion: open,
  serverReady: open,
  overview: read,
  github: read,
  changes: read,
  project: read,
  boardLaneItems: read,
  projectTask: read,
  pullRequestFiles: read,
  projectBlob: read,
  mergeCheck: read,
  task: read,
  taskRuns: read,
  item: read,
  detail: read,
  runTranscript: read,
  runText: read,
  runOutput: read,
  githubChanges: read,
  desk: read,
  statistics: read,
  runStatistics: read,
  agents: read,
  previewLoop: read,
  configurationCapabilities: read,
  configurationPlugins: read,
  configurationTemplate: read,
  configurationHead: read,
  configurationWrites: read,
  configurationLabels: read,
  configurationRevisions: read,
  configurationRevision: read,
  configurationEntity: read,
  configuration: read,
};

/**
 * The declaration of each operation of the operator group: the write operations', which the
 * Operator resolves, the configuration writes', which the configuration editor resolves, and the
 * minimum permission of every other operation.
 */
type OperatorDeclarations = { readonly [K in OperatorEndpoint]: Declaration };

const operatorDeclarations: OperatorDeclarations = {
  ...readDeclarations,
  ...writeDeclarations,
  ...configurationDeclarations,
};

/**
 * The minimum permission of each operation of the operator group, from its declaration. The route
 * policy checks it; the Operator and the configuration editor check the operation's target.
 */
export const operatorPermissions = Record.map(operatorDeclarations, ({ permission }) => permission);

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
