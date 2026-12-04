import { useCan } from "~/lib/permissions";
import {
  UsersIcon,
  ArrowsClockwiseIcon,
  GearSixIcon,
  ClockCounterClockwiseIcon,
  TagIcon,
  HardDrivesIcon,
  RobotIcon,
  ShieldCheckIcon,
} from "@phosphor-icons/react";
import { Link, useMatchRoute, useParams } from "@tanstack/react-router";
import { RepositoryName } from "@usine/core/repository";
import type { ProjectView } from "@usine/orchestrator/operator";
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
import { projectId, projectName } from "~/lib/overview";
import { membersLabel } from "~/lib/strings";

/**
 * The pages of one project after Board and Tasks. `open` is who gets the row: every member, or
 * only an instance admin.
 */
export const PROJECT_PAGES = [
  {
    to: "/projects/$project/loops",
    label: navigationCopy.loops,
    icon: ArrowsClockwiseIcon,
    open: "members",
  },
  {
    to: "/projects/$project/access",
    label: navigationCopy.access,
    icon: ShieldCheckIcon,
    open: "members",
  },
  {
    to: "/projects/$project/history",
    label: navigationCopy.history,
    icon: ClockCounterClockwiseIcon,
    open: "admins",
  },
  {
    to: "/projects/$project/settings",
    label: navigationCopy.settings,
    icon: GearSixIcon,
    open: "members",
  },
] as const;

/** The pages of the whole instance. A page with `menu: false` has no row in the sidebar. */
const INSTANCE_PAGES = [
  {
    to: "/configuration/agents",
    label: navigationCopy.agents,
    icon: RobotIcon,
    open: "admins",
    menu: true,
  },
  {
    to: "/configuration/workers",
    label: navigationCopy.workers,
    icon: HardDrivesIcon,
    open: "admins",
    menu: true,
  },
  { to: "/members", label: membersLabel, icon: UsersIcon, open: "admins", menu: true },
  {
    to: "/configuration/access",
    label: navigationCopy.access,
    icon: ShieldCheckIcon,
    open: "members",
    menu: true,
  },
  {
    to: "/configuration/history",
    label: navigationCopy.history,
    icon: ClockCounterClockwiseIcon,
    open: "admins",
    menu: true,
  },
  {
    to: "/configuration/settings",
    label: navigationCopy.settings,
    icon: GearSixIcon,
    open: "admins",
    menu: true,
  },
  {
    to: "/configuration/labels",
    label: navigationCopy.labels,
    icon: TagIcon,
    open: "admins",
    menu: false,
  },
] as const;

/** Returns the instance pages that the member gets a link to, in menu order. */
export const useInstancePages = () => {
  const admin = useCan("admin");
  const configuration = useShowsView("configuration");
  const members = useShowsView("members");
  return INSTANCE_PAGES.filter(
    ({ to, open, menu }) =>
      menu && (admin || open === "members") && (to === "/members" ? members : configuration),
  );
};

/** The rows of the Instance group. The open page's row is active. */
export const InstanceMenu = () => {
  const pages = useInstancePages();
  const matchRoute = useMatchRoute();
  return (
    <SidebarMenu>
      {pages.map(({ to, label, icon: Glyph }) => (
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
    </SidebarMenu>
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
        entry={params.binding ?? params.agent ?? params.worker ?? params.label ?? repository}
        repository={repository}
      />
    </>
  );
};

type ProjectPageCrumbsProps = { readonly project: ProjectView | undefined };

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
