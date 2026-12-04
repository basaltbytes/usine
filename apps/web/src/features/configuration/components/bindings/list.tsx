import { useSuspenseQuery } from "@tanstack/react-query";
import { Link, linkOptions, useNavigate } from "@tanstack/react-router";
import type { ConfigurationView } from "@usine/orchestrator/operator";
import { FillCell } from "~/components/fill-cell";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "~/components/ui/table";
import { EmptyList } from "~/components/empty-list";
import { DetailSection } from "~/features/configuration/components/section";
import { membersQuery } from "~/lib/members/queries";
import { OpeningRow, rowLinkClass } from "~/components/opening-row";
import { bindingCopy, emptyListCopy, plural } from "~/features/configuration/strings";

type Binding = ConfigurationView["bindings"][number];

const projectName = (configuration: ConfigurationView, { scope }: Binding) =>
  scope._tag === "Project"
    ? configuration.projects.find(({ id }) => id === scope.project)?.name
    : undefined;

type BindingRowProps = {
  readonly binding: Binding;
  readonly member: string | undefined;
  /** The name of the project of the binding's scope, shown only on the instance's page. */
  readonly project: string | undefined;
  readonly scoped: boolean;
};

const BindingRow = ({ binding, member, project, scoped }: BindingRowProps) => {
  const navigate = useNavigate();
  const link =
    binding.scope._tag === "Project"
      ? linkOptions({
          to: "/projects/$project/access/$binding",
          params: { project: binding.scope.project, binding: binding.name },
        })
      : linkOptions({ to: "/configuration/access/$binding", params: { binding: binding.name } });
  return (
    <OpeningRow open={() => void navigate(link)}>
      <TableCell size="roomy">
        <Link {...link} onClick={(event) => event.stopPropagation()} className={rowLinkClass}>
          {binding.name}
        </Link>
      </TableCell>
      <TableCell>
        {member === undefined ? (
          <span className="text-muted-foreground">{bindingCopy.unenrolledMember}</span>
        ) : (
          <span className="font-mono text-xs">{member}</span>
        )}
      </TableCell>
      <TableCell>{bindingCopy.roles[binding.role]}</TableCell>
      {scoped ? (
        <FillCell />
      ) : (
        <FillCell className="hidden whitespace-normal sm:table-cell">
          {binding.scope._tag === "Instance" ? (
            <span className="text-muted-foreground">{bindingCopy.instance}</span>
          ) : (
            (project ?? binding.scope.project)
          )}
        </FillCell>
      )}
    </OpeningRow>
  );
};

type BindingsSectionProps = {
  readonly configuration: ConfigurationView;
  /** Lists the role bindings whose scope is this project; without it, those of the instance. */
  readonly project?: string | undefined;
};

/** The role bindings of one scope. Only an instance admin can read the members that it names. */
export const BindingsSection = ({ configuration, project }: BindingsSectionProps) => {
  const { data: members } = useSuspenseQuery(membersQuery());
  const bindings = configuration.bindings.filter(({ scope }) =>
    project === undefined
      ? scope._tag === "Instance"
      : scope._tag === "Project" && scope.project === project,
  );
  return (
    <DetailSection title={bindingCopy.title} aside={plural(bindings.length, "role binding")}>
      {bindings.length === 0 ? (
        <EmptyList {...emptyListCopy.binding} />
      ) : (
        <div className="-mx-2">
          <Table>
            <TableHeader>
              <TableRow variant="static">
                <TableHead>Role binding</TableHead>
                <TableHead>{bindingCopy.member}</TableHead>
                <TableHead>{bindingCopy.role}</TableHead>
                {project === undefined ? (
                  <TableHead className="hidden sm:table-cell">{bindingCopy.scope}</TableHead>
                ) : (
                  <TableHead />
                )}
              </TableRow>
            </TableHeader>
            <TableBody>
              {bindings.map((binding) => (
                <BindingRow
                  key={binding.name}
                  binding={binding}
                  member={members.find(({ id }) => id === binding.member)?.login}
                  project={projectName(configuration, binding)}
                  scoped={project !== undefined}
                />
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </DetailSection>
  );
};
