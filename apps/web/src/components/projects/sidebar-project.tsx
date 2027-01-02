import { GearSixIcon, KanbanIcon, ListChecksIcon } from "@phosphor-icons/react";
import { Link, useMatchRoute } from "@tanstack/react-router";
import type { RunId } from "@usine/core/run";
import { useProjectPages } from "~/components/configuration/navigation";
import { RepositoryMark } from "~/components/repository-mark";
import { RunningRows } from "~/components/runs/running/rows";
import { StateMark } from "~/components/runs/running/state-mark";
import { TextTooltip } from "~/components/text-tooltip";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "~/components/ui/collapsible";
import {
  SidebarFoldCaret,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem,
} from "~/components/ui/sidebar";
import { navigationCopy } from "~/lib/configuration/strings";
import { projectId, projectName, type ProjectIdentity } from "~/lib/overview";
import { projectWorkLabel } from "~/lib/projects/strings";
import { opensRun, type RunningRow } from "~/lib/runs/running";
import { repositoryCountLabel } from "~/lib/strings";

type CountsProps = { readonly needs: number; readonly running: number };

/** What the row of a project says about the work that has no row under it. */
const Counts = ({ needs, running }: CountsProps) => (
  <span
    aria-hidden="true"
    className="flex shrink-0 items-center gap-2 text-xs font-medium tabular-nums"
  >
    {needs > 0 && (
      <span className="flex items-center gap-1 text-ink-wait">
        <StateMark status="waiting" />
        {needs}
      </span>
    )}
    {running > 0 && (
      <span className="flex items-center gap-1 font-normal text-muted-foreground">
        <StateMark status="running" />
        {running}
      </span>
    )}
  </span>
);

/** The pages of a project that the member gets, in menu order, and whether each is on screen. */
const usePages = (current: boolean) => {
  const matchRoute = useMatchRoute();
  const pages = useProjectPages();
  const settings = pages.filter(({ tab }) => tab !== null);
  const [firstTab] = settings;
  return [
    {
      to: "/projects/$project/tasks",
      label: navigationCopy.allTasks,
      icon: ListChecksIcon,
      active: matchRoute({ to: "/projects/$project/tasks", fuzzy: true }) !== false,
    },
    {
      to: "/projects/$project",
      label: navigationCopy.board,
      icon: KanbanIcon,
      active: matchRoute({ to: "/projects/$project" }) !== false,
    },
    ...pages
      .filter(({ tab }) => tab === null)
      .map(({ to, label, icon }) => ({
        to,
        label,
        icon,
        active: matchRoute({ to, fuzzy: true }) !== false,
      })),
    // Settings is one row for its tabs: it opens the first one that the member gets and is active
    // on each of them.
    ...(firstTab === undefined
      ? []
      : [
          {
            to: firstTab.to,
            label: navigationCopy.settings,
            icon: GearSixIcon,
            active: settings.some(({ to }) => matchRoute({ to, fuzzy: true }) !== false),
          },
        ]),
  ].map((page) => ({ ...page, active: current && page.active }));
};

type SidebarProjectProps = {
  readonly project: ProjectIdentity;
  /** The project's runs, with the ones that wait for the operator first. */
  readonly runs: ReadonlyArray<RunningRow>;
  /** The project's entries that need attention. Some have no run, and so no row. */
  readonly needs: number;
  /** Whether the page on screen belongs to the project. */
  readonly current: boolean;
  /** The run whose page is open, if any. */
  readonly openRun: RunId | undefined;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly className?: string | undefined;
};

/** Renders a project that folds: its runs, then its pages. */
export const SidebarProject = ({
  project,
  runs,
  needs,
  current,
  openRun,
  open,
  onOpenChange,
  className,
}: SidebarProjectProps) => {
  const pages = usePages(current);
  const name = projectName(project);
  const repositories = project.repositories.length;
  const repositoriesLabel = repositories > 1 ? repositoryCountLabel(repositories) : undefined;
  const waiting = runs.filter(({ status }) => status !== "running").length;
  const attention = Math.max(needs, waiting);
  const running = runs.length - waiting;
  const listed = pages.some(({ active }) => active) || runs.some((row) => opensRun(row, openRun));
  const selected = current && !(open && listed);
  const shownNeeds = open && attention === waiting ? 0 : attention;
  const shownRunning = open ? 0 : running;
  const described = [repositoriesLabel, projectWorkLabel(attention, running)].filter(
    (part) => part !== undefined && part !== "",
  );
  return (
    <Collapsible
      open={open}
      onOpenChange={onOpenChange}
      render={<SidebarMenuItem className={className} />}
    >
      <TextTooltip text={repositoriesLabel} repeats>
        <SidebarMenuButton
          isActive={selected}
          aria-current={selected ? "true" : undefined}
          aria-description={described.length === 0 ? undefined : described.join(", ")}
          render={<CollapsibleTrigger />}
        >
          <RepositoryMark repository={project.repository} />
          <span className="min-w-0 flex-1 truncate">{name}</span>
          {shownNeeds + shownRunning > 0 && <Counts needs={shownNeeds} running={shownRunning} />}
          <SidebarFoldCaret />
        </SidebarMenuButton>
      </TextTooltip>
      <CollapsibleContent className="collapsible-motion">
        <SidebarMenuSub variant="flat" aria-label={name}>
          <RunningRows rows={runs} openRun={openRun} />
          {pages.map(({ to, label, icon: Glyph, active }) => (
            <SidebarMenuSubItem key={to}>
              <SidebarMenuSubButton
                isActive={active}
                aria-current={active ? "page" : undefined}
                render={
                  <Link
                    to={to}
                    params={{ project: projectId(project) }}
                    // Without `exact`, Board is also the current page on every page below it.
                    activeOptions={{
                      exact: to === "/projects/$project",
                      includeSearch: false,
                    }}
                  />
                }
              >
                <Glyph aria-hidden="true" />
                <span>{label}</span>
              </SidebarMenuSubButton>
            </SidebarMenuSubItem>
          ))}
        </SidebarMenuSub>
      </CollapsibleContent>
    </Collapsible>
  );
};
