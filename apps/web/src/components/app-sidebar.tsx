import { SessionMenu } from "~/components/session-menu";
import {
  CaretRightIcon,
  ChatsCircleIcon,
  GearSixIcon,
  KanbanIcon,
  ListChecksIcon,
  PlusIcon,
  SquaresFourIcon,
} from "@phosphor-icons/react";
import { conversationsTitle } from "~/lib/conversations/strings";
import { Link, useMatchRoute } from "@tanstack/react-router";
import type { ProjectId } from "@usine/core/project";
import type { RunId } from "@usine/core/run";
import { RepositoryMark } from "~/components/repository-mark";
import { RunningRows } from "~/components/runs/running-rows";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "~/components/ui/collapsible";
import type { RunningGroup } from "~/lib/runs/running";
import { runningTitle } from "~/lib/runs/strings";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupAction,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem,
} from "~/components/ui/sidebar";
import { UsineMark } from "~/components/usine-mark";
import { cn } from "~/lib/utils";
import {
  InstanceMenu,
  PROJECT_PAGES,
  useInstancePages,
  useProjectPages,
} from "~/components/configuration/navigation";
import { TextTooltip } from "~/components/text-tooltip";
import { navigationCopy } from "~/lib/configuration/strings";
import { useInstanceCan } from "~/lib/permissions";
import { projectId, projectName, type ProjectIdentity } from "~/lib/overview";
import { repositoryCountLabel } from "~/lib/strings";
import { useShowsView } from "~/hooks/use-web-pages";

/**
 * `tasks` covers the Tasks list and Task pages; `loops` covers a Project's Loops pages;
 * `project-configuration` covers its Access, History, and Settings pages and the page that creates
 * a Project; `project` covers other
 * Project pages, such as a Run page. `configuration` covers the Instance pages except Members.
 */
export type OperatorView =
  | "desk"
  | "board"
  | "tasks"
  | "project"
  | "loops"
  | "project-configuration"
  | "configuration"
  | "members"
  | "tokens"
  | "conversations";

export const useOperatorView = (): OperatorView => {
  const matchRoute = useMatchRoute();
  if (matchRoute({ to: "/conversations" }) !== false) return "conversations";
  if (matchRoute({ to: "/members" }) !== false) return "members";
  if (matchRoute({ to: "/tokens" }) !== false) return "tokens";
  if (matchRoute({ to: "/configuration", fuzzy: true }) !== false) return "configuration";
  if (matchRoute({ to: "/" }) !== false) return "desk";
  if (matchRoute({ to: "/projects/$project/tasks", fuzzy: true }) !== false) return "tasks";
  if (matchRoute({ to: "/projects/$project/loops", fuzzy: true }) !== false) return "loops";
  if (
    matchRoute({ to: "/projects/new" }) !== false ||
    PROJECT_PAGES.some(({ to }) => matchRoute({ to, fuzzy: true }) !== false)
  )
    return "project-configuration";
  if (matchRoute({ to: "/projects/$project" }) !== false) return "board";
  return "project";
};

type AttentionCountProps = { readonly count: number };

const AttentionCount = ({ count }: AttentionCountProps) => (
  <SidebarMenuBadge variant="attention" className="right-2 min-w-0">
    {count}
    <span className="sr-only"> need attention</span>
  </SidebarMenuBadge>
);

type RunningSectionProps = {
  readonly groups: ReadonlyArray<RunningGroup>;
  readonly openRun: RunId | undefined;
};

/** The runs in progress and what waits for the operator, under a header that folds them. */
const RunningSection = ({ groups, openRun }: RunningSectionProps) => (
  <Collapsible defaultOpen render={<SidebarGroup spacing="section" />}>
    <SidebarGroupLabel className="group/running" render={<CollapsibleTrigger />}>
      <span className="flex items-center gap-1.5">
        <CaretRightIcon
          aria-hidden="true"
          className="size-3 group-data-panel-open/running:rotate-90"
        />
        {runningTitle}
        <span className="tabular-nums">
          {groups.reduce((count, { rows }) => count + rows.length, 0)}
        </span>
      </span>
    </SidebarGroupLabel>
    <CollapsibleContent render={<SidebarGroupContent />}>
      <RunningRows groups={groups} openRun={openRun} />
    </CollapsibleContent>
  </Collapsible>
);

type AppSidebarProps = {
  readonly projects: ReadonlyArray<ProjectIdentity>;
  readonly view: OperatorView;
  readonly project: ProjectId | undefined;
  /** Needs you entry count per Project. */
  readonly needsYou: ReadonlyMap<ProjectId, number>;
  /** Total Needs you entries, including those without a Project. */
  readonly needsYouTotal: number;
  readonly runningTotal: number;
  /** The work in progress and what waits for the operator, by project. */
  readonly running: ReadonlyArray<RunningGroup>;
  /** The run whose page is open, if any. */
  readonly openRun: RunId | undefined;
  readonly live: boolean;
};

export const AppSidebar = ({
  projects,
  view,
  project,
  needsYou,
  needsYouTotal,
  runningTotal,
  running,
  openRun,
  live,
}: AppSidebarProps) => {
  const conversations = useShowsView("conversations");
  const configuration = useShowsView("configuration");
  const can = useInstanceCan();
  const instancePages = useInstancePages();
  const matchRoute = useMatchRoute();
  const projectPages = useProjectPages();
  const settingsTabs = projectPages.filter(({ tab }) => tab !== null);
  return (
    <Sidebar variant="inset">
      <SidebarHeader spacing="roomy">
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton content="brand" render={<Link to="/" />}>
              {/* `align-middle` centers the mark on the x-height, and `-ml-px` on the icon column. */}
              <span className="-ml-px">
                <UsineMark className="mr-1.75 inline-block size-4.5! align-middle" />
                usine
              </span>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarHeader>
      {/* The rows of Running fill the sidebar up to its edges, past the padding of the inset one. */}
      <SidebarContent className="group-data-[variant=inset]:-mx-2">
        <div className="group-data-[variant=inset]:px-2">
          <SidebarGroup>
            <SidebarGroupContent>
              <SidebarMenu>
                <SidebarMenuItem>
                  <SidebarMenuButton
                    content="summary"
                    isActive={view === "desk"}
                    render={<Link to="/" />}
                  >
                    <SquaresFourIcon aria-hidden="true" />
                    <span>Overview</span>
                  </SidebarMenuButton>
                  <SidebarMenuBadge variant="summary" className="right-2">
                    <span className="text-run-active">
                      {runningTotal}
                      <span className="sr-only"> running</span>
                    </span>
                    {needsYouTotal > 0 && (
                      <span className="text-needs-you">
                        {needsYouTotal}
                        <span className="sr-only"> need attention</span>
                      </span>
                    )}
                  </SidebarMenuBadge>
                </SidebarMenuItem>
                {conversations && (
                  <SidebarMenuItem>
                    <SidebarMenuButton
                      isActive={view === "conversations"}
                      render={<Link to="/conversations" />}
                    >
                      <ChatsCircleIcon aria-hidden="true" />
                      <span>{conversationsTitle}</span>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                )}
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>
          {running.length > 0 && <RunningSection groups={running} openRun={openRun} />}
          <SidebarGroup spacing="section">
            <SidebarGroupLabel>Projects</SidebarGroupLabel>
            {configuration && can.createEntity.project.allowed && (
              <TextTooltip text={navigationCopy.newProject} repeats>
                <SidebarGroupAction
                  aria-label={navigationCopy.newProject}
                  render={<Link to="/projects/new" />}
                >
                  <PlusIcon aria-hidden="true" />
                </SidebarGroupAction>
              </TextTooltip>
            )}
            <SidebarGroupContent>
              <SidebarMenu spacing="relaxed">
                {projects.map((entry) => {
                  const count = needsYou.get(projectId(entry)) ?? 0;
                  const params = { project: projectId(entry) };
                  const current = project === projectId(entry);
                  const repositories = entry.repositories.length;
                  return (
                    <SidebarMenuItem key={projectId(entry)}>
                      {/* On Board and Tasks pages that row is active; on other Project pages, such as
                      a Run page, the Project row is active. */}
                      <TextTooltip
                        text={repositories > 1 ? repositoryCountLabel(repositories) : undefined}
                      >
                        <SidebarMenuButton
                          content={count > 0 ? "action" : undefined}
                          isActive={current && view === "project"}
                          render={<Link to="/projects/$project" params={params} />}
                        >
                          <RepositoryMark repository={entry.repository} />
                          <span>{projectName(entry)}</span>
                        </SidebarMenuButton>
                      </TextTooltip>
                      {count > 0 && <AttentionCount count={count} />}
                      {/* The open project, and the only project, lists its pages. Sub-row icons line
                      up with the project name, and fills span the full row. */}
                      {(current || projects.length === 1) && (
                        <SidebarMenuSub variant="flat" className="mx-0 translate-x-0">
                          <SidebarMenuSubItem>
                            <SidebarMenuSubButton
                              indent="icon"
                              isActive={current && view === "board"}
                              className="translate-x-0"
                              render={<Link to="/projects/$project" params={params} />}
                            >
                              <KanbanIcon aria-hidden="true" />
                              <span>Board</span>
                            </SidebarMenuSubButton>
                          </SidebarMenuSubItem>
                          <SidebarMenuSubItem>
                            <SidebarMenuSubButton
                              indent="icon"
                              isActive={current && view === "tasks"}
                              className="translate-x-0"
                              render={<Link to="/projects/$project/tasks" params={params} />}
                            >
                              <ListChecksIcon aria-hidden="true" />
                              <span>Tasks</span>
                            </SidebarMenuSubButton>
                          </SidebarMenuSubItem>
                          {projectPages
                            .filter(({ tab }) => tab === null)
                            .map(({ to, label, icon: Glyph }) => (
                              <SidebarMenuSubItem key={to}>
                                <SidebarMenuSubButton
                                  indent="icon"
                                  isActive={current && matchRoute({ to, fuzzy: true }) !== false}
                                  className="translate-x-0"
                                  render={<Link to={to} params={params} />}
                                >
                                  <Glyph aria-hidden="true" />
                                  <span>{label}</span>
                                </SidebarMenuSubButton>
                              </SidebarMenuSubItem>
                            ))}
                          {/* Settings is one row for its tabs: it opens the first one that the
                          member gets and is active on each of them. */}
                          {settingsTabs[0] !== undefined && (
                            <SidebarMenuSubItem>
                              <SidebarMenuSubButton
                                indent="icon"
                                isActive={
                                  current &&
                                  settingsTabs.some(
                                    ({ to }) => matchRoute({ to, fuzzy: true }) !== false,
                                  )
                                }
                                className="translate-x-0"
                                render={<Link to={settingsTabs[0].to} params={params} />}
                              >
                                <GearSixIcon aria-hidden="true" />
                                <span>{navigationCopy.settings}</span>
                              </SidebarMenuSubButton>
                            </SidebarMenuSubItem>
                          )}
                        </SidebarMenuSub>
                      )}
                    </SidebarMenuItem>
                  );
                })}
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>
          {instancePages.length > 0 && (
            <SidebarGroup spacing="section">
              <SidebarGroupLabel>{navigationCopy.instance}</SidebarGroupLabel>
              <SidebarGroupContent>
                <InstanceMenu />
              </SidebarGroupContent>
            </SidebarGroup>
          )}
        </div>
      </SidebarContent>
      <SidebarFooter spacing="roomy">
        <SessionMenu />
        {/* Shows trigger stream state, not server state, so idle pollers are not shown as running. */}
        <p className="flex h-8 items-center gap-2 px-2 text-xs text-muted-foreground">
          <span aria-hidden="true" className="flex size-4 items-center justify-center">
            <span className={cn("size-1.5 rounded-full", live ? "bg-run-succeeded" : "bg-faint")} />
          </span>
          {live ? "Live" : "Idle"}
        </p>
      </SidebarFooter>
    </Sidebar>
  );
};
