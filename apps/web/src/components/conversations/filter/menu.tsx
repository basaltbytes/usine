import { FunnelIcon } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { type AccessScope, InstanceScope, ProjectScope } from "@usine/core/access";
import { useConversationFilter } from "~/components/conversations/filter/provider";
import { TextTooltip } from "~/components/text-tooltip";
import { Button } from "~/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "~/components/ui/dropdown-menu";
import { isFiltered } from "~/lib/conversations/filter";
import {
  allProjectsLabel,
  archivedLabel,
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

/** The button that opens the inbox's filters; it uses the accent colour while one is on. */
export const FilterMenu = () => {
  const { filter, setFilter } = useConversationFilter();
  const { data: projects = [] } = useQuery({
    ...overviewQuery(),
    select: (overview) => overview.projects,
  });
  const choices: ReadonlyArray<{
    readonly label: string;
    readonly scope: AccessScope | undefined;
  }> = [
    { label: allProjectsLabel, scope: undefined },
    { label: instanceScope, scope: InstanceScope.make() },
    ...projects.map((project) => ({
      label: projectName(project),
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
      <DropdownMenuContent align="end" className="w-auto min-w-48">
        <DropdownMenuCheckboxItem
          checked={filter.unread}
          onCheckedChange={(unread) => setFilter({ ...filter, unread })}
        >
          {unreadLabel}
        </DropdownMenuCheckboxItem>
        <DropdownMenuCheckboxItem
          checked={filter.archived}
          onCheckedChange={(archived) => setFilter({ ...filter, archived })}
        >
          {archivedLabel}
        </DropdownMenuCheckboxItem>
        <DropdownMenuSeparator />
        <DropdownMenuRadioGroup value={scopeValue(filter.scope)}>
          {choices.map(({ label, scope }) => (
            <DropdownMenuRadioItem
              key={scopeValue(scope)}
              value={scopeValue(scope)}
              onClick={() => setFilter({ ...filter, scope })}
            >
              {label}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
};
