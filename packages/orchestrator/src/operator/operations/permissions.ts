import { InstanceScope, type Permission, type PermissionGrant, permits } from "@usine/core/access";
import { WritePermission } from "@usine/core/permission-request";
import { Record, Schema } from "effect";
import { configurationDeclarations } from "../configuration/declarations.ts";
import type { OperatorApi } from "../http.ts";
import { writeDeclarations } from "./declarations.ts";

/** The permission that an operation of the operator group needs at least, or `public` for none. */
type MinimumPermission = "public" | Permission;

type OperatorEndpoint = keyof typeof OperatorApi.groups.operator.endpoints;

/** What the declaration of every operation of the operator group states. */
interface Declaration {
  readonly permission: MinimumPermission;
}

// An operation that needs no more than `read` checks its own target, or filters its result.
const read = { permission: "read" } as const;
const open = { permission: "public" } as const;

/**
 * The declaration of each operation of the operator group: the write operations', which the
 * Operator resolves, the configuration writes', which the configuration editor resolves, and the
 * minimum permission of every other operation.
 */
type OperatorDeclarations = { readonly [K in OperatorEndpoint]: Declaration };

const operatorDeclarations: OperatorDeclarations = {
  serverVersion: open,
  serverReady: open,
  overview: read,
  changes: read,
  project: read,
  boardLaneItems: read,
  projectTask: read,
  pullRequestFiles: read,
  task: read,
  taskRuns: read,
  item: read,
  detail: read,
  runTranscript: read,
  runText: read,
  githubChanges: read,
  desk: read,
  statistics: read,
  runStatistics: read,
  agents: read,
  previewLoop: read,
  configurationCapabilities: read,
  configurationHead: read,
  configurationWrites: read,
  configurationLabels: read,
  configurationRevisions: read,
  configurationRevision: read,
  configurationEntity: read,
  configuration: read,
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
export const permitsSomewhere = (grants: ReadonlyArray<PermissionGrant>, permission: string) =>
  permission === "public" ||
  permits(grants, "admin", InstanceScope.make()) ||
  grants.some((grant) => grant.permission === permission);

/**
 * Whether an operation whose minimum permission is `permission` needs more than `read`. A
 * supervisor turn's credential can't call such an operation; the turn requests the call instead.
 */
export const needsMoreThanRead = (permission: string): permission is WritePermission =>
  Schema.is(WritePermission)(permission);
