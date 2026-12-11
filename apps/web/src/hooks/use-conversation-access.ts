import { useQuery } from "@tanstack/react-query";
import { type AccessScope, InstanceScope, ProjectScope } from "@usine/core/access";
import { TurnMember } from "@usine/core/conversation";
import { instanceScope, readOnlyNote } from "~/lib/conversations/strings";
import { overviewQuery, projectId, projectName } from "~/lib/overview";
import { sessionQuery, useInstanceCan } from "~/lib/permissions";

/** Returns the name of a conversation's scope: the project's display name, or the instance. */
export const useScopeName = (scope: AccessScope): string => {
  const project = scope._tag === "Project" ? scope.project : undefined;
  const { data } = useQuery({
    ...overviewQuery(),
    select: (overview) => overview.projects.find((entry) => projectId(entry) === project),
  });
  if (scope._tag === "Instance") return instanceScope;
  return data === undefined ? scope.project : projectName(data);
};

/** A scope the member can start a conversation in, as the scope picker lists it. */
export type ScopeChoice = {
  readonly value: string;
  readonly label: string;
  readonly scope: AccessScope;
};

/** The value of the instance in the scope picker; project IDs are kebab-case, so none is equal. */
export const INSTANCE_CHOICE = "instance";

/** Returns the scopes the member may talk to the supervisor in: the instance, then each project. */
export const useScopeChoices = (): ReadonlyArray<ScopeChoice> => {
  const can = useInstanceCan();
  const { data: projects = [] } = useQuery({
    ...overviewQuery(),
    select: (overview) => overview.projects,
  });
  const instance = InstanceScope.make();
  return [
    ...(can.converse.allowed
      ? [{ value: INSTANCE_CHOICE, label: instanceScope, scope: instance }]
      : []),
    ...projects.flatMap((project) =>
      project.can.converse.allowed
        ? [
            {
              value: projectId(project),
              label: projectName(project),
              scope: ProjectScope.make({ project: projectId(project) }),
            },
          ]
        : [],
    ),
  ];
};

/** Returns the signed-in member, or `undefined` for a credential without one. */
export const useMember = (): TurnMember | undefined => {
  const { data } = useQuery({ ...sessionQuery(), select: (session) => session.member });
  return data === undefined || data === null ? undefined : TurnMember.make(data);
};

/**
 * Returns why the signed-in member can't post in `scope`, or `undefined` when they can, from the
 * `converse` entry of the instance or of the scope's project.
 */
export const useReadOnlyReason = (scope: AccessScope): string | undefined => {
  const can = useInstanceCan();
  const member = useMember();
  const project = scope._tag === "Project" ? scope.project : undefined;
  const { data: projectCan } = useQuery({
    ...overviewQuery(),
    select: (overview) =>
      overview.projects.find((entry) => projectId(entry) === project)?.can.converse,
  });
  const name = useScopeName(scope);
  const entry = scope._tag === "Instance" ? can.converse : projectCan;
  // Posting needs a signed-in member, whom the reply names, as well as the converse entry.
  return member !== undefined && entry?.allowed === true ? undefined : readOnlyNote(name);
};
