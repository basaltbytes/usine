import type { InstanceCan } from "@usine/api/auth";
import {
  administratorPermissions,
  InstanceScope,
  PermissionGrant,
  permits,
  ProjectScope,
} from "@usine/core/access";
import { allowed, type Can, refused } from "@usine/core/can";
import { coreMessage } from "@usine/api/messages";
import type { ProjectId } from "@usine/core/project";
import {
  converseEntry,
  createEntityEntry,
  entryFor,
  instanceEntry,
  operationNotGranted,
} from "@usine/orchestrator/operator";
import { Option } from "effect";
import type { Access } from "./authentication.ts";
import { ceilingAdmits } from "./model.ts";
import { authPermissions } from "@usine/api/permissions";

const instance = InstanceScope.make();

/** A sign-in or member operation that needs admin on the instance. */
type AdminOperation = {
  readonly [K in keyof typeof authPermissions]: (typeof authPermissions)[K] extends "admin"
    ? K
    : never;
}[keyof typeof authPermissions];

/** Returns what the credential of `access` may do on the instance now, by operation ID. */
export const instanceCan = (access: Access): InstanceCan => {
  const who = {
    grants: access.permissions,
    admits: (operation: string) => ceilingAdmits(access.operations, operation),
  };
  const auth = (operation: AdminOperation): Can =>
    entryFor(who, `authentication.${operation}`, authPermissions[operation], instance, allowed);
  // A device token manages tokens only for an admin; any member manages them from a browser.
  const tokens = (operation: "tokens" | "createToken" | "setScopes" | "revokeToken"): Can =>
    (operation === "createToken" || operation === "setScopes") &&
    Option.exists(access.token, ({ kind }) => kind === "device") &&
    !permits(access.permissions, "admin", instance)
      ? refused(coreMessage("auth.browser_session_required", {}))
      : Option.isNone(access.member)
        ? refused(coreMessage("auth.member_required", { action: "manage_tokens" }))
        : who.admits(`authentication.${operation}`)
          ? allowed
          : // Any member manages their own tokens, so the operation needs only read.
            refused(operationNotGranted(`authentication.${operation}`, "read"));
  const none = Option.none<ProjectId>();
  return {
    members: auth("members"),
    addMember: auth("addMember"),
    removeMember: auth("removeMember"),
    tokens: tokens("tokens"),
    createToken: tokens("createToken"),
    setScopes: tokens("setScopes"),
    revokeToken: tokens("revokeToken"),
    upgradeStatus: instanceEntry(who, "upgradeStatus"),
    checkUpgrade: instanceEntry(who, "checkUpgrade"),
    requestUpgrade: instanceEntry(who, "requestUpgrade"),
    cancelUpgrade: instanceEntry(who, "cancelUpgrade"),
    checkGitHubAccess: instanceEntry(who, "checkGitHubAccess"),
    githubAccess: instanceEntry(who, "githubAccess"),
    workers: instanceEntry(who, "workers"),
    configurationRepositories: instanceEntry(who, "configurationRepositories"),
    setup: entryFor(who, "setup.activate", "admin", instance, allowed),
    createEntity: {
      settings: createEntityEntry(who, "settings", none),
      worker: createEntityEntry(who, "worker", none),
      repository: createEntityEntry(who, "repository", none),
      project: createEntityEntry(who, "project", none),
      label: createEntityEntry(who, "label", none),
      loop: createEntityEntry(who, "loop", none),
      agent: createEntityEntry(who, "agent", none),
      binding: createEntityEntry(who, "binding", none),
      rule: createEntityEntry(who, "rule", none),
      plugin: createEntityEntry(who, "plugin", none),
    },
    converse: converseEntry(who, instance, Option.isSome(access.member)),
  };
};

/**
 * Returns the grants that the credential of `access` may give a device token: for an instance
 * admin, admin and each permission on each project of `projects`; for another member, their own.
 */
export const grantableScopes = (
  access: Access,
  projects: ReadonlyArray<ProjectId>,
): ReadonlyArray<PermissionGrant> =>
  permits(access.permissions, "admin", instance)
    ? [
        ...administratorPermissions,
        ...projects.flatMap((project) =>
          (["read", "operate", "maintain"] as const).map((permission) =>
            PermissionGrant.make({ permission, scope: ProjectScope.make({ project }) }),
          ),
        ),
      ]
    : access.permissions;
