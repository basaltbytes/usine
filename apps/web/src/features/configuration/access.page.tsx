import { useSuspenseQuery } from "@tanstack/react-query";
import type { Project } from "@usine/core/project";
import type { ConfigurationView } from "@usine/api/configuration";
import { BindingsSection } from "~/features/configuration/components/bindings/list";
import { AllowedCalls } from "~/features/configuration/components/grants/calls";
import { GrantsTable } from "~/features/configuration/components/grants/grants";
import { ConfigurationPage, DetailSection } from "~/features/configuration/components/section";
import { useCanEditEntity } from "~/features/configuration/hooks/can-edit";
import { entityKey } from "~/features/configuration/lib/entities";
import { bindingCopy, grantCopy } from "~/features/configuration/strings";
import { navigationCopy } from "~/lib/configuration/strings";
import { membersQuery } from "~/lib/members/queries";
import { useInstanceCan } from "~/lib/permissions";

type ProjectAccessProps = {
  readonly configuration: ConfigurationView;
  readonly project: Project;
};

/** A project's Access page: its role bindings, for an instance admin, and its standing grants. */
export const ProjectAccess = ({ configuration, project }: ProjectAccessProps) => {
  const can = useInstanceCan();
  return (
    <ConfigurationPage title={navigationCopy.access} createKind="binding" project={project.id}>
      {can.members.allowed && (
        <BindingsSection configuration={configuration} project={project.id} />
      )}
      <DetailSection title={grantCopy.title}>
        <p className="max-w-2xl text-muted-foreground">{grantCopy.description}</p>
        <GrantsTable project={project.id} />
      </DetailSection>
    </ConfigurationPage>
  );
};

type InstanceAccessProps = {
  readonly configuration: ConfigurationView;
  /** Opens the form for a new role binding with this member's login selected. */
  readonly initialMember: string | undefined;
};

/**
 * The instance's Access page: the role bindings whose scope is the instance, for an instance
 * admin, and the calls that supervisor turns ran. A standing grant always has a project, so it is
 * on that project's Access page.
 */
export const InstanceAccess = ({ configuration, initialMember }: InstanceAccessProps) => {
  const can = useInstanceCan();
  return (
    <ConfigurationPage
      key={initialMember}
      title={navigationCopy.access}
      createKind="binding"
      initialMember={can.createEntity.binding.allowed ? initialMember : undefined}
    >
      {can.members.allowed && <BindingsSection configuration={configuration} />}
      <DetailSection title={grantCopy.calls}>
        <p className="max-w-2xl text-muted-foreground">{grantCopy.callsDescription}</p>
        <AllowedCalls />
      </DetailSection>
    </ConfigurationPage>
  );
};

type BindingDetailProps = {
  readonly name: string;
  readonly configuration: ConfigurationView;
};

/**
 * The page of one role binding. A member who can edit it gets the form of its member, scope, and
 * role. Another member gets the three values to read.
 */
export const BindingDetail = ({ name, configuration }: BindingDetailProps) => {
  const { data: members } = useSuspenseQuery(membersQuery());
  const entity = entityKey("binding", name);
  const editable = useCanEditEntity(entity);
  const binding = configuration.bindings.find((entry) => entry.name === name);
  return (
    <ConfigurationPage title={name} entity={entity} direct>
      {!editable && binding !== undefined && (
        <p>
          {members.find(({ id }) => id === binding.member)?.login ?? bindingCopy.unenrolledMember} ·{" "}
          {binding.role} ·{" "}
          {binding.scope._tag === "Instance" ? bindingCopy.instance : binding.scope.project}
        </p>
      )}
    </ConfigurationPage>
  );
};
