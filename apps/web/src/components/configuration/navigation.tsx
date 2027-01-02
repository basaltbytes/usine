import { useInstanceCan, usePermissions } from "~/lib/permissions";
import type { InstanceCan } from "@usine/api/auth";
import { permits, ProjectScope } from "@usine/core/access";
import type { Can } from "@usine/core/can";
import { ProjectId } from "@usine/core/project";
import {
  ChatsCircleIcon,
  UsersIcon,
  ArrowsClockwiseIcon,
  GearSixIcon,
  ClockCounterClockwiseIcon,
  HardDrivesIcon,
  PuzzlePieceIcon,
  RobotIcon,
  ShieldCheckIcon,
} from "@phosphor-icons/react";
import { Link, useMatchRoute, useParams } from "@tanstack/react-router";
import { RepositoryName } from "@usine/core/repository";
import { Schema } from "effect";
import type { ReactElement } from "react";
import { RepositoryMark } from "~/components/repository-mark";
import {
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "~/components/ui/breadcrumb";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "~/components/ui/sidebar";
import { useShowsView } from "~/hooks/use-web-pages";
import { navigationCopy } from "~/lib/configuration/strings";
import { projectId, projectName, type ProjectIdentity } from "~/lib/overview";
import { membersLabel } from "~/lib/strings";

/**
 * The pages of one project after All tasks and Board. Every member who can read the project gets them:
 * the server lets them read its configuration and its revisions. A page with a `tab` is a tab of
 * the project's Settings, which has one row in the sidebar.
 */
export const PROJECT_PAGES = [
  {
    to: "/projects/$project/loops",
    label: navigationCopy.loops,
    icon: ArrowsClockwiseIcon,
    tab: null,
  },
  {
    to: "/projects/$project/settings",
    label: navigationCopy.settings,
    icon: GearSixIcon,
    tab: navigationCopy.general,
  },
  {
    to: "/projects/$project/access",
    label: navigationCopy.access,
    icon: ShieldCheckIcon,
    tab: navigationCopy.access,
  },
  {
    to: "/projects/$project/history",
    label: navigationCopy.history,
    icon: ClockCounterClockwiseIcon,
    tab: navigationCopy.history,
  },
] as const;

/**
 * The pages of the whole instance. `open` is who gets the page: every member, or a member whose
 * session allows the instance read that the page loads. A page with `menu: false` has no row in the
 * sidebar, and a page with a `tab` is a tab of the instance's Settings, which has one row.
 */
const INSTANCE_PAGES = [
  {
    to: "/configuration/agents",
    label: navigationCopy.agents,
    icon: RobotIcon,
    open: (can: InstanceCan) => can.createEntity.agent,
    menu: true,
    tab: null,
  },
  {
    to: "/configuration/workers",
    label: navigationCopy.workers,
    icon: HardDrivesIcon,
    open: (can: InstanceCan) => can.workers,
    menu: true,
    tab: null,
  },
  {
    to: "/configuration/plugins",
    label: navigationCopy.plugins,
    icon: PuzzlePieceIcon,
    open: (can: InstanceCan) => can.createEntity.plugin,
    menu: true,
    tab: null,
  },
  {
    to: "/members",
    label: membersLabel,
    icon: UsersIcon,
    open: (can: InstanceCan) => can.members,
    menu: true,
    tab: null,
  },
  {
    to: "/configuration/settings",
    label: navigationCopy.settings,
    icon: GearSixIcon,
    open: (can: InstanceCan) => can.createEntity.settings,
    menu: true,
    tab: navigationCopy.general,
  },
  {
    to: "/configuration/supervisor",
    label: navigationCopy.supervisor,
    icon: ChatsCircleIcon,
    open: "members",
    menu: true,
    tab: navigationCopy.supervisor,
  },
  {
    to: "/configuration/access",
    label: navigationCopy.access,
    icon: ShieldCheckIcon,
    open: "members",
    menu: true,
    tab: navigationCopy.access,
  },
  {
    to: "/configuration/history",
    label: navigationCopy.history,
    icon: ClockCounterClockwiseIcon,
    open: (can: InstanceCan) => can.createEntity.settings,
    menu: true,
    tab: navigationCopy.history,
  },
] as const;

/** Returns whether a page whose `open` is `open` has a link for a member who may do `can`. */
const opens = (open: "members" | ((can: InstanceCan) => Can), can: InstanceCan) =>
  open === "members" || open(can).allowed;

/**
 * Returns the project pages that the member gets a link to, in menu order. With the essential
 * pages, that is Loops only.
 */
export const useProjectPages = () => {
  const configuration = useShowsView("project-configuration");
  return PROJECT_PAGES.filter(({ tab }) => configuration || tab === null);
};

/** Returns whether the member can read `project`, an ID from the URL that may name no project. */
const useReadsProject = (project: string | undefined): boolean => {
  const permissions = usePermissions();
  return (
    Schema.is(ProjectId)(project) && permits(permissions, "read", ProjectScope.make({ project }))
  );
};

/** Returns the instance pages that the member gets a link to, in menu order. */
export const useInstancePages = () => {
  const can = useInstanceCan();
  const configuration = useShowsView("configuration");
  const members = useShowsView("members");
  return INSTANCE_PAGES.filter(
    ({ to, open, menu }) =>
      menu && opens(open, can) && (to === "/members" ? members : configuration),
  );
};

/**
 * The rows of the Instance group. The open page's row is active. Settings is one row for its tabs:
 * it opens the first tab that the member gets and is active on each of them.
 */
export const InstanceMenu = () => {
  const pages = useInstancePages();
  const matchRoute = useMatchRoute();
  const tabs = pages.filter(({ tab }) => tab !== null);
  const first = tabs[0];
  return (
    <SidebarMenu>
      {pages
        .filter(({ tab }) => tab === null)
        .map(({ to, label, icon: Glyph }) => (
          <SidebarMenuItem key={to}>
            <SidebarMenuButton
              isActive={matchRoute({ to, fuzzy: true }) !== false}
              render={<Link to={to} />}
            >
              <Glyph aria-hidden="true" />
              <span>{label}</span>
            </SidebarMenuButton>
          </SidebarMenuItem>
        ))}
      {first !== undefined && (
        <SidebarMenuItem>
          <SidebarMenuButton
            isActive={tabs.some(({ to }) => matchRoute({ to, fuzzy: true }) !== false)}
            render={<Link to={first.to} />}
          >
            <GearSixIcon aria-hidden="true" />
            <span>{navigationCopy.settings}</span>
          </SidebarMenuButton>
        </SidebarMenuItem>
      )}
    </SidebarMenu>
  );
};

/** The `before` box lights under the pointer and has the focus ring. The label and its line are 8px inside it. */
const tabClass =
  "relative isolate flex h-10 items-center px-2 text-sm font-medium text-muted-foreground outline-none transition-colors duration-150 before:absolute before:inset-x-0 before:inset-y-1.5 before:-z-10 before:rounded-md before:transition-colors before:duration-150 hover:text-foreground hover:before:bg-muted/60 focus-visible:before:ring-2 focus-visible:before:ring-ring/70 focus-visible:before:ring-inset aria-[current=page]:text-foreground aria-[current=page]:before:bg-transparent aria-[current=page]:after:absolute aria-[current=page]:after:inset-x-2 aria-[current=page]:after:bottom-0 aria-[current=page]:after:h-0.5 aria-[current=page]:after:bg-foreground";

/**
 * The tabs of a project's or the instance's Settings, above the page: General, Access, and
 * History, for the ones that the member gets. Renders nothing on other pages, and nothing for a
 * project that the member can't read.
 */
export const SettingsTabs = () => {
  const matchRoute = useMatchRoute();
  const { project } = useParams({ strict: false });
  const instancePages = useInstancePages().filter(({ tab }) => tab !== null);
  const projectPages = useProjectPages().filter(({ tab }) => tab !== null);
  const on = (to: (typeof PROJECT_PAGES | typeof INSTANCE_PAGES)[number]["to"]) =>
    matchRoute({ to, fuzzy: true }) !== false;
  const readable = useReadsProject(project);
  const inProject = project !== undefined && readable && projectPages.some(({ to }) => on(to));
  if (!inProject && !instancePages.some(({ to }) => on(to))) return null;
  return (
    <nav
      aria-label={navigationCopy.settings}
      className="flex shrink-0 gap-1 border-b border-border px-2 md:px-3"
    >
      {inProject
        ? projectPages.map(({ to, tab }) => (
            <Link
              key={to}
              to={to}
              params={{ project }}
              aria-current={on(to) ? "page" : undefined}
              className={tabClass}
            >
              {tab}
            </Link>
          ))
        : instancePages.map(({ to, tab }) => (
            <Link key={to} to={to} aria-current={on(to) ? "page" : undefined} className={tabClass}>
              {tab}
            </Link>
          ))}
    </nav>
  );
};

/** Returns the repository that the `owner` and `repo` route params spell, if any. */
const useRepositoryParam = () => {
  const { owner, repo } = useParams({ strict: false });
  return owner === undefined || repo === undefined ? undefined : `${owner}/${repo}`;
};

type EntryCrumbsProps = {
  /** The page's label and the link to it, or `undefined` on a page that no list has. */
  readonly page: { readonly label: string; readonly link: ReactElement } | undefined;
  readonly entry: string | undefined;
  readonly repository: string | undefined;
};

/** Renders the page's crumb, then the open entry's crumb. */
const EntryCrumbs = ({ page, entry, repository }: EntryCrumbsProps) => (
  <>
    {page !== undefined && (
      <>
        <BreadcrumbSeparator />
        <BreadcrumbItem>
          {entry === undefined ? (
            <BreadcrumbPage>{page.label}</BreadcrumbPage>
          ) : (
            <BreadcrumbLink render={page.link}>{page.label}</BreadcrumbLink>
          )}
        </BreadcrumbItem>
      </>
    )}
    {entry !== undefined && (
      <>
        <BreadcrumbSeparator />
        <BreadcrumbItem>
          <BreadcrumbPage variant="icon" className="flex items-center wrap-anywhere">
            {repository !== undefined && Schema.is(RepositoryName)(repository) && (
              <RepositoryMark repository={repository} />
            )}
            {entry}
          </BreadcrumbPage>
        </BreadcrumbItem>
      </>
    )}
  </>
);

/** Renders a breadcrumb such as `Instance › Agents`, followed by the open entry. */
export const InstanceCrumbs = () => {
  const matchRoute = useMatchRoute();
  const params = useParams({ strict: false });
  const repository = useRepositoryParam();
  const page = INSTANCE_PAGES.find(({ to }) => matchRoute({ to, fuzzy: true }) !== false);
  return (
    <>
      <BreadcrumbItem>{navigationCopy.instance}</BreadcrumbItem>
      <EntryCrumbs
        page={page === undefined ? undefined : { label: page.label, link: <Link to={page.to} /> }}
        entry={params.binding ?? params.agent ?? params.worker ?? params.plugin ?? repository}
        repository={repository}
      />
    </>
  );
};

type ProjectPageCrumbsProps = { readonly project: ProjectIdentity | undefined };

/**
 * Renders a breadcrumb such as `usine › Loops`, followed by the open entry. Without a project, the
 * page is the one that creates a project.
 */
export const ProjectPageCrumbs = ({ project }: ProjectPageCrumbsProps) => {
  const matchRoute = useMatchRoute();
  const params = useParams({ strict: false });
  const repository = useRepositoryParam();
  if (project === undefined && matchRoute({ to: "/projects/new" }) === false)
    return (
      <BreadcrumbItem>
        <BreadcrumbPage>{params.project}</BreadcrumbPage>
      </BreadcrumbItem>
    );
  if (project === undefined)
    return (
      <BreadcrumbItem>
        <BreadcrumbPage>{navigationCopy.newProject}</BreadcrumbPage>
      </BreadcrumbItem>
    );
  const target = { project: projectId(project) };
  const page = PROJECT_PAGES.find(({ to }) => matchRoute({ to, fuzzy: true }) !== false);
  return (
    <>
      <BreadcrumbItem>
        <BreadcrumbLink
          variant="icon"
          className="flex items-center"
          render={<Link to="/projects/$project" params={target} />}
        >
          <RepositoryMark repository={project.repository} />
          {projectName(project)}
        </BreadcrumbLink>
      </BreadcrumbItem>
      <EntryCrumbs
        page={
          page === undefined
            ? undefined
            : { label: page.label, link: <Link to={page.to} params={target} /> }
        }
        entry={params.loop ?? params.binding ?? repository}
        repository={repository}
      />
    </>
  );
};
