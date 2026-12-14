import { queryOptions } from "@tanstack/react-query";
import type { InstanceCan, Member } from "@usine/api/auth";
import type { PermissionGrant } from "@usine/core/access";
import { type Can, refused } from "@usine/core/can";
import { Message, MessageCode } from "@usine/core/message";
import { createContext, useContext } from "react";
import { readSession } from "./api";

/**
 * What the web reads of the session: the effective permissions, what the member may do on the
 * instance, the grants they may give a token, and the signed-in member and the refusal when the
 * server sends them.
 */
export type Session = {
  readonly permissions: ReadonlyArray<PermissionGrant>;
  readonly can: InstanceCan;
  readonly grantable: ReadonlyArray<PermissionGrant>;
  /** The signed-in member; null for the local admin token or setup. */
  readonly member?: Pick<Member, "id" | "login"> | null;
  /** Why the member can't sign in while the instance acts as a personal identity. */
  readonly refusal?: string;
};

export const sessionQuery = () =>
  queryOptions({
    queryKey: ["auth-session"],
    queryFn: (): Promise<Session> => readSession(),
    staleTime: 60_000,
    refetchInterval: (query) =>
      canReadOverview(query.state.data?.permissions ?? []) ? false : 60_000,
    meta: { refreshLabel: "Session", read: { operation: "authentication.session" } },
  });

/** What the signed-in member may do, as their session gives it. */
export type Access = Pick<Session, "permissions" | "can" | "grantable">;

const unread: Can = refused(
  Message.make({
    code: MessageCode.make("auth.session_unread"),
    data: {},
    message: "Your session hasn't loaded yet.",
  }),
);

/** The access of a member whose session hasn't loaded: no permission, and every entry refused. */
const noAccess: Access = {
  permissions: [],
  grantable: [],
  can: {
    members: unread,
    addMember: unread,
    removeMember: unread,
    tokens: unread,
    createToken: unread,
    setScopes: unread,
    revokeToken: unread,
    upgradeStatus: unread,
    checkUpgrade: unread,
    requestUpgrade: unread,
    cancelUpgrade: unread,
    checkGitHubAccess: unread,
    githubAccess: unread,
    workers: unread,
    configurationRepositories: unread,
    setup: unread,
    createEntity: {
      settings: unread,
      worker: unread,
      repository: unread,
      project: unread,
      label: unread,
      loop: unread,
      agent: unread,
      binding: unread,
      rule: unread,
      plugin: unread,
    },
    converse: unread,
  },
};

export const AccessContext = createContext<Access>(noAccess);
export const canReadOverview = (grants: ReadonlyArray<PermissionGrant>) =>
  grants.some(({ permission }) => permission === "read" || permission === "admin");
export const usePermissions = () => useContext(AccessContext).permissions;
/** Returns what the signed-in member may do on the instance now. */
export const useInstanceCan = () => useContext(AccessContext).can;
/** Returns the grants that the signed-in member may give a device token. */
export const useGrantable = () => useContext(AccessContext).grantable;
