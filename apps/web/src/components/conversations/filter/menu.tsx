import { ArchiveIcon, ChatsCircleIcon, FunnelIcon, StackIcon, XIcon } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { type AccessScope, InstanceScope, ProjectScope } from "@usine/core/access";
import type { ReactNode } from "react";
import { useConversationFilter } from "~/components/conversations/filter/provider";
import { RepositoryMark } from "~/components/repository-mark";
import { TextTooltip } from "~/components/text-tooltip";
import { Button } from "~/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "~/components/ui/dropdown-menu";
import { isFiltered, noFilter } from "~/lib/conversations/filter";
import {
  allProjectsLabel,
  archivedLabel,
  clearFiltersLabel,
  filterConversationsLabel,
  instanceScope,
  unreadLabel,
} from "~/lib/conversations/strings";
import { overviewQuery, projectId, projectName } from "~/lib/overview";

/** The radio value of a scope. A project ID has no colon, so no project equals another choice. */
const scopeValue = (scope: AccessScope | undefined) =>
  scope === undefined
    ? "scope:all"
    : scope._tag === "Instance"
      ? "scope:instance"
      : `project:${scope.project}`;

type LeadProps = { readonly children: ReactNode };

/** What stands before an entry's label, in the width of a repository mark so the labels line up. */
const Lead = ({ children }: LeadProps) => (
  <span aria-hidden="true" className="flex size-4 shrink-0 items-center justify-center">
    {children}
  </span>
);

/** The button that opens the inbox's filters; it uses the accent colour while one is on. */
export const FilterMenu = () => {
  const { filter, setFilter } = useConversationFilter();
  const { data: projects = [] } = useQuery({
    ...overviewQuery(),
    select: (overview) => overview.projects,
  });
  const choices: ReadonlyArray<{
    readonly label: string;
    readonly lead: ReactNode;
    readonly scope: AccessScope | undefined;
  }> = [
    { label: allProjectsLabel, lead: <StackIcon />, scope: undefined },
    { label: instanceScope, lead: <ChatsCircleIcon />, scope: InstanceScope.make() },
    ...projects.map((project) => ({
      label: projectName(project),
      lead: <RepositoryMark repository={project.repository} />,
      scope: ProjectScope.make({ project: projectId(project) }),
    })),
  ];
  const filtered = isFiltered(filter);
  return (
    <DropdownMenu>
      <TextTooltip text={filterConversationsLabel} repeats>
        <DropdownMenuTrigger
          render={
            <Button
              variant="ghost"
              size="icon"
              tone={filtered ? "accent" : "muted"}
              className="shrink-0 pointer-coarse:size-11"
            />
          }
          aria-label={filterConversationsLabel}
        >
          <FunnelIcon weight={filtered ? "fill" : "regular"} />
        </DropdownMenuTrigger>
      </TextTooltip>
      {/* Opens away from the titles of the rows it filters, and only as far over them as a narrow
          window needs. */}
      <DropdownMenuContent
        align="start"
        collisionAvoidance={{ align: "shift" }}
        className="w-auto min-w-48"
      >
        <DropdownMenuCheckboxItem
          checked={filter.unread}
          onCheckedChange={(unread) => setFilter({ ...filter, unread })}
        >
          <Lead>
            <span className="size-2 rounded-full bg-primary" />
          </Lead>
          {unreadLabel}
        </DropdownMenuCheckboxItem>
        <DropdownMenuCheckboxItem
          checked={filter.archived}
          onCheckedChange={(archived) => setFilter({ ...filter, archived })}
        >
          <Lead>
            <ArchiveIcon />
          </Lead>
          {archivedLabel}
        </DropdownMenuCheckboxItem>
        <DropdownMenuSeparator />
        <DropdownMenuRadioGroup value={scopeValue(filter.scope)}>
          {choices.map(({ label, lead, scope }) => (
            <DropdownMenuRadioItem
              key={scopeValue(scope)}
              value={scopeValue(scope)}
              onClick={() => setFilter({ ...filter, scope })}
            >
              <Lead>{lead}</Lead>
              {label}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        {filtered && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={() => setFilter(noFilter)}>
              <Lead>
                <XIcon />
              </Lead>
              {clearFiltersLabel}
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
};
