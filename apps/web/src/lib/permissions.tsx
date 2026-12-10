import { changes } from "~/lib/query-changes";
import type { RepositoryName } from "@usine/core/repository";
import { overviewQuery, projectForRepository } from "./overview";
import { queryOptions, useQuery } from "@tanstack/react-query";
import {
  PermissionGrant,
  InstanceScope,
  ProjectScope,
  permits,
  type Permission,
} from "@usine/core/access";
import { ProjectId } from "@usine/core/project";
import { Option, Schema } from "effect";
import { createContext, useContext } from "react";
import type { Member } from "@usine/api/auth";
import { authApi } from "./api";

/**
 * What the web reads of the session: the effective permissions, and the signed-in member and the
 * refusal when the server sends them.
 */
export type Session = {
  readonly permissions: ReadonlyArray<PermissionGrant>;
  /** The signed-in member; null for the local admin token or setup. */
  readonly member?: Pick<Member, "id" | "login"> | null;
  /** Why the member can't sign in while the instance acts as a personal identity. */
  readonly refusal?: string;
};

export const sessionQuery = () =>
  queryOptions({
    queryKey: ["auth-session"],
    queryFn: (): Promise<Session> => authApi((client) => client.session()),
    staleTime: 60_000,
    refetchInterval: (query) =>
      canReadOverview(query.state.data?.permissions ?? []) ? false : 60_000,
    meta: { refreshLabel: "Session", changes: changes.kind() },
  });
export const PermissionsContext = createContext<ReadonlyArray<PermissionGrant>>([]);
export const canReadOverview = (grants: ReadonlyArray<PermissionGrant>) =>
  grants.some(({ permission }) => permission === "read" || permission === "admin");
export const usePermissions = () => useContext(PermissionsContext);
export const useCan = (permission: Permission, project?: string) => {
  const grants = usePermissions();
  const parsed = Schema.decodeUnknownOption(ProjectId)(project);
  return permits(
    grants,
    permission,
    Option.match(parsed, {
      onNone: () => InstanceScope.make(),
      onSome: (project) => ProjectScope.make({ project }),
    }),
  );
};
export const useCanOperateLoop = (loop: string) =>
  useCan("operate", loop.includes("/") ? loop.split("/")[0] : undefined);

export const useCanOperateRepository = (repository: RepositoryName) => {
  const permissions = usePermissions();
  const { data } = useQuery({
    ...overviewQuery(),
    enabled: canReadOverview(permissions) && !permits(permissions, "admin", InstanceScope.make()),
  });
  return useCan("operate", projectForRepository(data?.projects ?? [], repository)?.id);
};
