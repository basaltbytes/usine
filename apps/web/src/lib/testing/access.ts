import type { InstanceCan } from "@usine/api/auth";
import { InstanceScope, PermissionGrant } from "@usine/core/access";
import { allowed, refused } from "@usine/core/can";
import { Message, MessageCode } from "@usine/core/message";
import type { Access, Session } from "~/lib/permissions";

/** The `can` of an instance admin: every entry allowed. */
const adminCan: InstanceCan = {
  members: allowed,
  addMember: allowed,
  removeMember: allowed,
  tokens: allowed,
  createToken: allowed,
  setScopes: allowed,
  revokeToken: allowed,
  upgradeStatus: allowed,
  checkUpgrade: allowed,
  requestUpgrade: allowed,
  cancelUpgrade: allowed,
  checkGitHubAccess: allowed,
  githubAccess: allowed,
  workers: allowed,
  configurationRepositories: allowed,
  setup: allowed,
  createEntity: {
    settings: allowed,
    worker: allowed,
    repository: allowed,
    project: allowed,
    label: allowed,
    loop: allowed,
    agent: allowed,
    binding: allowed,
    rule: allowed,
    plugin: allowed,
  },
  converse: allowed,
};

/** An instance admin's grants, as the server sends them. */
export const adminGrants = [
  PermissionGrant.make({ permission: "admin", scope: InstanceScope.make() }),
];

/** The access of an instance admin. */
export const adminAccess: Access = {
  permissions: adminGrants,
  can: adminCan,
  grantable: adminGrants,
};

/** An instance admin's session, without a member. */
export const adminSession: Session = { ...adminAccess, member: null };

const refusedHere = refused(
  Message.make({
    code: MessageCode.make("access.denied"),
    data: { needs: "admin" },
    message: "You need the admin permission on the instance.",
  }),
);

/**
 * The access of a member who isn't an instance admin: `grants`, and every instance entry refused
 * except their tokens and, with operate on the instance, talking to the supervisor.
 */
const memberAccess = (grants: ReadonlyArray<PermissionGrant>): Access => ({
  permissions: grants,
  grantable: grants,
  can: {
    members: refusedHere,
    addMember: refusedHere,
    removeMember: refusedHere,
    upgradeStatus: refusedHere,
    checkUpgrade: refusedHere,
    requestUpgrade: refusedHere,
    cancelUpgrade: refusedHere,
    checkGitHubAccess: refusedHere,
    githubAccess: refusedHere,
    workers: refusedHere,
    configurationRepositories: refusedHere,
    setup: refusedHere,
    tokens: allowed,
    createToken: allowed,
    setScopes: allowed,
    revokeToken: allowed,
    createEntity: {
      settings: refusedHere,
      worker: refusedHere,
      repository: refusedHere,
      project: refusedHere,
      label: refusedHere,
      loop: refusedHere,
      agent: refusedHere,
      binding: refusedHere,
      rule: refusedHere,
      plugin: refusedHere,
    },
    converse: refusedHere,
  },
});

/** Returns the access of `grants`: an instance admin's for an admin grant, else a member's. */
export const accessOf = (grants: ReadonlyArray<PermissionGrant>): Access =>
  grants.some(({ permission }) => permission === "admin")
    ? { ...adminAccess, permissions: grants }
    : memberAccess(grants);

/** Returns the session of `grants`, with `member`. */
export const sessionOf = (
  grants: ReadonlyArray<PermissionGrant>,
  member: Session["member"] = null,
): Session => ({ ...accessOf(grants), member });

/**
 * Returns the JSON body of a session read, without a member, for the grants in `permissions`, a
 * JSON array of grants: an instance admin's `can` when they hold admin, else a member's.
 */
export const sessionJsonOf = (permissions: string): string => {
  const grants: ReadonlyArray<{ readonly permission: string }> = JSON.parse(permissions);
  const admin = grants.some(({ permission }) => permission === "admin");
  const can = admin ? adminCan : memberAccess([]).can;
  return `{"member":null,"csrf":"","permissions":${permissions},"grantable":${permissions},"can":${JSON.stringify(can)}}`;
};

/** The JSON body of an instance admin's session read, without a member. */
export const adminSessionJson = () =>
  sessionJsonOf('[{"permission":"admin","scope":{"_tag":"Instance"}}]');
