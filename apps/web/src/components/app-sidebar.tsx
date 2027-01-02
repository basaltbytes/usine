import { SessionMenu } from "~/components/session-menu";
import { ChatsCircleIcon, PlusIcon, SquaresFourIcon } from "@phosphor-icons/react";
import { conversationsTitle } from "~/lib/conversations/strings";
import { Link, useMatchRoute } from "@tanstack/react-router";
import type { ProjectId } from "@usine/core/project";
import type { RunId } from "@usine/core/run";
import { SidebarProject } from "~/components/projects/sidebar-project";
import { RunningCards } from "~/components/runs/running/card";
import { RunningRows } from "~/components/runs/running/rows";
import type { RunningGroup } from "~/lib/runs/running";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "~/components/ui/collapsible";
import {
  Sidebar,
  SidebarContent,
  SidebarFoldCaret,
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
} from "~/components/ui/sidebar";
import { UsineMark } from "~/components/usine-mark";
import { cn } from "~/lib/utils";
import {
  InstanceMenu,
  PROJECT_PAGES,
  useInstancePages,
} from "~/components/configuration/navigation";
import { TextTooltip } from "~/components/text-tooltip";
import { navigationCopy } from "~/lib/configuration/strings";
import { useInstanceCan } from "~/lib/permissions";
import { projectId, type ProjectIdentity } from "~/lib/overview";
import { useScrollEdges } from "~/hooks/use-scroll-edges";
import { useSidebarFolds } from "~/hooks/use-sidebar-folds";
import { useShowsView } from "~/hooks/use-web-pages";

/**
 * `tasks` covers All tasks and Task pages; `loops` covers a Project's Loops pages;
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

type InstanceSectionProps = {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
};

/** The Instance pages, under a header that folds them. */
const InstanceSection = ({ open, onOpenChange }: InstanceSectionProps) => (
  <Collapsible open={open} onOpenChange={onOpenChange} render={<SidebarGroup />}>
    <SidebarGroupLabel render={<CollapsibleTrigger />}>
      {navigationCopy.instance}
      <SidebarFoldCaret />
    </SidebarGroupLabel>
    <CollapsibleContent className="collapsible-motion">
      <SidebarGroupContent>
        <InstanceMenu />
      </SidebarGroupContent>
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
  const folds = useSidebarFolds();
  const [listRef, list] = useScrollEdges();
  const [instanceRef, instance] = useScrollEdges();
  const runsOf = (id: ProjectId | null) =>
    running.find((group) => group.project === id)?.rows ?? [];
  const unplaced = runsOf(null);
  return (
    <Sidebar variant="inset">
      <SidebarHeader spacing="roomy">
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton content="brand" render={<Link to="/" />}>
              {/* `align-middle` centers the mark on the x-height, and `-ml-px` on the icon column. */}
              <span className="-ml-px">
                <UsineMark className="mr-1.75 inline-block size-4.5 align-middle" />
                usine
              </span>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarHeader>
      <div className="flex min-h-0 flex-1 flex-col">
        <SidebarContent ref={listRef}>
          <RunningCards>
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
                {unplaced.length > 0 && (
                  <SidebarMenuSub variant="flat">
                    <RunningRows rows={unplaced} openRun={openRun} />
                  </SidebarMenuSub>
                )}
                <SidebarMenu>
                  {projects.map((entry, index) => {
                    const id = projectId(entry);
                    const before = projects[index - 1];
                    // What lists rows stands apart from the next project.
                    const apart =
                      before === undefined
                        ? unplaced.length > 0
                        : folds.isOpen(`project:${projectId(before)}`);
                    return (
                      <SidebarProject
                        key={id}
                        project={entry}
                        runs={runsOf(id)}
                        needs={needsYou.get(id) ?? 0}
                        current={project === id}
                        openRun={openRun}
                        open={folds.isOpen(`project:${id}`)}
                        onOpenChange={(open) => folds.setOpen(`project:${id}`, open)}
                        className={apart ? "mt-1.25" : undefined}
                      />
                    );
                  })}
                </SidebarMenu>
              </SidebarGroupContent>
            </SidebarGroup>
          </RunningCards>
        </SidebarContent>
        {instancePages.length > 0 && (
          <SidebarContent ref={instanceRef} pinned divided={list.below}>
            <InstanceSection
              open={folds.isOpen("instance")}
              onOpenChange={(open) => folds.setOpen("instance", open)}
            />
          </SidebarContent>
        )}
      </div>
      <SidebarFooter spacing="roomy" divided={instance.below}>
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
