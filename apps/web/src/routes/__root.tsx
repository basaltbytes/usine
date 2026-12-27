import { connectChanges } from "~/lib/changes";
import { MemberShell } from "~/components/member-shell";
import { canReadOverview, sessionQuery } from "~/lib/permissions";
import { CommandPalette } from "~/components/command-palette/palette";
import { PageCommandsProvider, PageCommandsScope } from "~/components/command-palette/context";
import { RefreshProvider } from "~/components/refresh/provider";
import { membersLabel, pageNotShownCopy, tokensPageLabel } from "~/lib/strings";
import { ConversationFilterProvider } from "~/components/conversations/filter/provider";
import { ChatsCircleIcon, WarningIcon } from "@phosphor-icons/react";
import { RunCrumbs } from "~/components/runs/crumbs";
import { ConversationId } from "@usine/core/conversation";
import { Tooltip, TooltipContent, TooltipTrigger } from "~/components/ui/tooltip";
import { type KeptScroll, KeptScrollContext } from "~/hooks/use-kept-scroll";
import { useUnreadConversations } from "~/hooks/use-conversations";
import { useOpenConversation } from "~/hooks/use-open-conversation";
import {
  conversationQuery,
  conversationsQuery,
  conversationStatusQuery,
  unreadConversationsQuery,
} from "~/lib/conversations/queries";
import {
  conversationsTitle,
  openConversationsLabel,
  openConversationsWithUnread,
} from "~/lib/conversations/strings";
import {
  useQuery,
  useQueryClient,
  useSuspenseQuery,
  type QueryClient,
} from "@tanstack/react-query";
import {
  createRootRouteWithContext,
  type ErrorComponentProps,
  Link,
  Outlet,
  useNavigate,
  useMatchRoute,
  useParams,
  useSearch,
  useRouter,
} from "@tanstack/react-router";
import { RepositoryName, canonicalRepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import type { NavigationProjectView, NavigationView } from "@usine/api/overview";
import { Schema } from "effect";
import { Suspense, lazy, useEffect, useState } from "react";
import { deskQuery } from "~/lib/desk/queries";
import { runDetailQuery } from "~/lib/runs/queries";
import { runningGroups } from "~/lib/runs/running";
import { AppSidebar, type OperatorView, useOperatorView } from "~/components/app-sidebar";
import { BootScreen } from "~/components/boot-screen";
import { cardIdentity } from "~/components/item/identity";
import { itemLabel } from "~/components/item/mark";
import { RepositoryMark } from "~/components/repository-mark";
import { TextTooltipProvider } from "~/components/text-tooltip";
import { Toaster } from "~/components/ui/toast";
import { Alert, AlertDescription, AlertTitle } from "~/components/ui/alert";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "~/components/ui/breadcrumb";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { SidebarInset, SidebarProvider, SidebarTrigger } from "~/components/ui/sidebar";
import {
  InstanceCrumbs,
  ProjectPageCrumbs,
  SettingsTabs,
} from "~/components/configuration/navigation";
import { navigationCopy } from "~/lib/configuration/strings";
import { NotificationTray } from "~/components/needs-you/notification-tray";
import { PageNotShown } from "~/components/page-not-shown";
import { loadShowsConversations, showsView, useSupervisorReady } from "~/hooks/use-web-pages";
import { rejectionMessage } from "~/lib/api";
import {
  attentionQuery,
  projectNeedCounts,
  overviewQuery,
  projectId,
  projectName,
  projectForRepository,
} from "~/lib/overview";

// Loaded on first open; it includes the transcript, Markdown, and message components.
const RunDrawer = lazy(() =>
  import("~/components/runs/drawer").then(({ RunDrawer: drawer }) => ({ default: drawer })),
);

// Loaded on first open, like the Run drawer.
const ConversationPanel = lazy(() =>
  import("~/components/conversations/panel").then(({ ConversationPanel: panel }) => ({
    default: panel,
  })),
);

/**
 * `run` and `conversation` are in the root search so the Run drawer and the supervisor inbox can
 * open over any route. `conversation` is a conversation ID, `new` for the form that starts one,
 * or `inbox` for the list with nothing open.
 */
const RootSearch = Schema.toStandardSchemaV1(
  Schema.Struct({
    run: Schema.optional(RunId),
    conversation: Schema.optional(
      Schema.Union([Schema.Literals(["inbox", "new"]), ConversationId]),
    ),
  }),
);

/** The header control that opens the supervisor inbox, with the member's unread count. */
const InboxButton = () => {
  const openConversation = useOpenConversation();
  const unread = useUnreadConversations();
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            size="toolbar"
            variant="ghost"
            className="relative h-9 shrink-0 pointer-coarse:h-11 pointer-coarse:min-w-11"
            aria-label={openConversationsWithUnread(unread)}
            onClick={() => openConversation("inbox")}
          />
        }
      >
        <ChatsCircleIcon aria-hidden="true" className="size-4" />
        {unread > 0 && (
          // Over the icon's corner, so the count appearing shifts nothing in the header.
          <Badge
            variant="counter"
            className="pointer-events-none absolute top-0.5 right-0 h-4 min-w-4"
          >
            {unread}
          </Badge>
        )}
      </TooltipTrigger>
      <TooltipContent side="bottom">{openConversationsLabel}</TooltipContent>
    </Tooltip>
  );
};

/**
 * Starts the header's unread count without holding the page for it, and loads the supervisor
 * inbox that `conversation` opens. A rejected conversation query is displayed inside the panel.
 */
const loadConversations = (
  queryClient: QueryClient,
  conversation: ConversationId | "inbox" | "new" | undefined,
) => {
  void queryClient.prefetchQuery(unreadConversationsQuery());
  return Promise.allSettled(
    conversation === undefined
      ? []
      : [
          queryClient.ensureQueryData(conversationStatusQuery()),
          queryClient.ensureQueryData(conversationsQuery()),
          ...(conversation === "new" || conversation === "inbox"
            ? []
            : [queryClient.ensureQueryData(conversationQuery(conversation))]),
        ],
  );
};

interface RouterContext {
  readonly queryClient: QueryClient;
}

type UnreachableProps = Readonly<ErrorComponentProps>;

const Unreachable = ({ error }: UnreachableProps) => {
  const router = useRouter();
  return (
    <BootScreen title="Server unreachable" description={rejectionMessage(error)} tone="error">
      <Button variant="outline" onClick={() => void router.invalidate()}>
        Retry
      </Button>
    </BootScreen>
  );
};

/** Returns the name of the Task with the item `number`: its originating item, else the item. */
const taskCrumb = (overview: NavigationView, repository: RepositoryName, number: string) => {
  const card = overview.identities.find(
    (card) =>
      canonicalRepositoryName(card.repository) === canonicalRepositoryName(repository) &&
      card.items.some((member) => String(member.number) === number),
  );
  return card === undefined
    ? `Item #${number}`
    : itemLabel({ ...cardIdentity(card).origin, state: null });
};

type CrumbsProps = {
  readonly view: OperatorView;
  readonly project: NavigationProjectView | undefined;
  readonly runId: RunId | undefined;
  readonly overview: NavigationView;
  /** The open Task page's originating item, such as `Issue #481`. */
  readonly task: string | undefined;
};

const Crumbs = ({ view, project, runId, overview, task }: CrumbsProps) => {
  if (view === "tokens")
    return (
      <BreadcrumbItem>
        <BreadcrumbPage>{tokensPageLabel}</BreadcrumbPage>
      </BreadcrumbItem>
    );
  if (view === "members")
    return (
      <>
        <BreadcrumbItem>{navigationCopy.instance}</BreadcrumbItem>
        <BreadcrumbSeparator />
        <BreadcrumbItem>
          <BreadcrumbPage>{membersLabel}</BreadcrumbPage>
        </BreadcrumbItem>
      </>
    );
  if (view === "configuration") return <InstanceCrumbs />;
  if (view === "project-configuration" || view === "loops")
    return <ProjectPageCrumbs project={project} />;
  if (view === "conversations")
    return (
      <BreadcrumbItem>
        <BreadcrumbPage>{conversationsTitle}</BreadcrumbPage>
      </BreadcrumbItem>
    );
  if (project === undefined)
    return (
      <BreadcrumbItem>
        <BreadcrumbPage>Overview</BreadcrumbPage>
      </BreadcrumbItem>
    );
  return (
    <>
      <BreadcrumbItem>
        {view === "board" ? (
          <BreadcrumbPage variant="icon" className="flex items-center">
            <RepositoryMark repository={project.repository} />
            {projectName(project)}
          </BreadcrumbPage>
        ) : (
          <BreadcrumbLink
            variant="icon"
            className="flex items-center"
            render={<Link to="/projects/$project" params={{ project: projectId(project) }} />}
          >
            <RepositoryMark repository={project.repository} />
            {projectName(project)}
          </BreadcrumbLink>
        )}
      </BreadcrumbItem>
      {view === "tasks" && (
        <>
          <BreadcrumbSeparator />
          <BreadcrumbItem>
            {task === undefined ? (
              <BreadcrumbPage>Tasks</BreadcrumbPage>
            ) : (
              <BreadcrumbLink
                render={
                  <Link to="/projects/$project/tasks" params={{ project: projectId(project) }} />
                }
              >
                Tasks
              </BreadcrumbLink>
            )}
          </BreadcrumbItem>
        </>
      )}
      {runId !== undefined && (
        <RunCrumbs
          runId={runId}
          overview={overview}
          taskName={(repository, number) => taskCrumb(overview, repository, number)}
        />
      )}
      {task !== undefined && (
        <>
          <BreadcrumbSeparator />
          <BreadcrumbItem>
            <BreadcrumbPage>{task}</BreadcrumbPage>
          </BreadcrumbItem>
        </>
      )}
    </>
  );
};

const Shell = () => {
  const queryClient = useQueryClient();
  // oxlint-disable-next-line usine/no-unreasoned-effect -- Subscribe the query cache to server change events.
  useEffect(() => connectChanges(queryClient), [queryClient]);
  // oxlint-disable-next-line usine/no-unreasoned-effect -- A visible window can regain focus without a visibility change.
  useEffect(() => {
    const refreshInbox = () => {
      for (const { queryKey } of [unreadConversationsQuery(), conversationsQuery()]) {
        void queryClient.refetchQueries(
          { queryKey, type: "active", exact: true },
          { cancelRefetch: false },
        );
      }
    };
    window.addEventListener("focus", refreshInbox);
    return () => window.removeEventListener("focus", refreshInbox);
  }, [queryClient]);
  const { data } = useSuspenseQuery(overviewQuery());
  const { data: needs } = useSuspenseQuery({
    ...attentionQuery(),
    select: (view) => view.needsYou,
  });
  // With the essential pages, this observes the supervisor's status, so a notice refetches it.
  const supervisorReady = useSupervisorReady(true);
  const inbox = showsView(data.webPages, "conversations", supervisorReady);
  const { run, conversation: requested } = Route.useSearch();
  const conversation = inbox ? requested : undefined;
  const view = useOperatorView();
  const hidden = !showsView(data.webPages, view, supervisorReady);
  // Plain useNavigate resolves "." against the current route; Route.useNavigate would pin it to "/".
  const navigate = useNavigate();
  const params = useParams({ strict: false });
  const search = useSearch({ strict: false });
  const repository =
    params.name === undefined || params.project === undefined
      ? search.repository
      : RepositoryName.make(`${params.project}/${params.name}`);
  const project =
    data.projects.find((entry) => projectId(entry) === params.project) ??
    (repository === undefined ? undefined : projectForRepository(data.projects, repository));
  const closeRun = () => void navigate({ to: ".", search: ({ run: _run, ...rest }) => rest });
  // Keeps the last opened Run so the Sheet stays mounted during its exit transition.
  const [shownRun, setShownRun] = useState(run);
  if (run !== undefined && run !== shownRun) setShownRun(run);
  const closeConversation = () =>
    void navigate({ to: ".", search: ({ conversation: _conversation, ...rest }) => rest });
  // The conversations page shows the inbox itself, so the search param opens no sheet there.
  const inboxPage = view === "conversations";
  const [shownConversation, setShownConversation] = useState(conversation);
  if (conversation !== undefined && conversation !== shownConversation)
    setShownConversation(conversation);
  const live = data._tag !== "NeedsSetup";
  const { data: desk } = useQuery({ ...deskQuery(), enabled: live });
  return (
    <Toaster>
      <SidebarProvider>
        <AppSidebar
          projects={data.projects}
          view={view}
          project={project === undefined ? undefined : projectId(project)}
          needsYou={projectNeedCounts(needs)}
          needsYouTotal={needs.length}
          runningTotal={
            new Set(
              data.projects.flatMap(({ runs }) =>
                runs.filter(({ state }) => state._tag === "Running").map(({ id }) => id),
              ),
            ).size
          }
          running={runningGroups(data, needs, desk?.running ?? [])}
          openRun={params.run === undefined ? undefined : RunId.make(params.run)}
          live={live}
        />
        <SidebarInset className="h-svh min-w-0 overflow-hidden">
          <PageCommandsProvider>
            <header className="flex h-12 shrink-0 items-center gap-2 border-b px-3 md:px-4">
              <SidebarTrigger tone="muted" />
              <Breadcrumb className="min-w-0 flex-1">
                <BreadcrumbList>
                  {hidden ? (
                    <BreadcrumbItem>
                      <BreadcrumbPage>{pageNotShownCopy.title}</BreadcrumbPage>
                    </BreadcrumbItem>
                  ) : (
                    <Crumbs
                      view={view}
                      project={project}
                      overview={data}
                      runId={params.run === undefined ? undefined : RunId.make(params.run)}
                      task={
                        project === undefined || params.number === undefined
                          ? undefined
                          : taskCrumb(data, repository ?? project.repository, params.number)
                      }
                    />
                  )}
                </BreadcrumbList>
              </Breadcrumb>
              <CommandPalette overview={data} />
              {inbox && <InboxButton />}
              <NotificationTray needs={needs} />
            </header>
            {/* A scroll to a focused element stops below a page's sticky header row. A page that
                tracks its scroll position, such as a task's walkthrough, finds this element by
                `data-scroll-root`. */}
            <div
              data-scroll-root
              className="flex min-h-0 flex-1 flex-col overflow-y-auto has-data-sticky:scroll-pt-16"
            >
              {data._tag === "NeedsSetup" && (
                <Alert variant="banner">
                  <WarningIcon weight="fill" className="text-needs-you" />
                  <AlertTitle size="lg">GitHub not connected</AlertTitle>
                  <AlertDescription className="max-w-prose">
                    <p>
                      <a href="/setup" className="underline underline-offset-4">
                        Finish setup
                      </a>{" "}
                      to connect this instance.
                    </p>
                  </AlertDescription>
                </Alert>
              )}
              <PageCommandsScope
                active={run === undefined && (conversation === undefined || inboxPage)}
              >
                <RefreshProvider>
                  {!hidden && <SettingsTabs />}
                  {hidden ? <PageNotShown view={view} /> : <Outlet />}
                </RefreshProvider>
              </PageCommandsScope>
            </div>
            <PageCommandsScope active={run !== undefined}>
              {shownRun !== undefined && (
                <Suspense fallback={null}>
                  <RunDrawer
                    key={shownRun}
                    runId={shownRun}
                    open={run !== undefined}
                    close={closeRun}
                  />
                </Suspense>
              )}
            </PageCommandsScope>
            {shownConversation !== undefined && !inboxPage && (
              <Suspense fallback={null}>
                <ConversationPanel
                  target={shownConversation}
                  open={conversation !== undefined}
                  close={closeConversation}
                  project={project === undefined ? undefined : projectId(project)}
                />
              </Suspense>
            )}
          </PageCommandsProvider>
        </SidebarInset>
      </SidebarProvider>
    </Toaster>
  );
};

const Root = () => {
  const matchRoute = useMatchRoute();
  const [positions] = useState(() => new Map<string, KeptScroll>());
  return (
    <TextTooltipProvider>
      {matchRoute({ to: "/sign-in" }) !== false || matchRoute({ to: "/setup" }) !== false ? (
        <Outlet />
      ) : (
        <MemberShell>
          <ConversationFilterProvider>
            <KeptScrollContext value={positions}>
              <Shell />
            </KeptScrollContext>
          </ConversationFilterProvider>
        </MemberShell>
      )}
    </TextTooltipProvider>
  );
};

export const Route = createRootRouteWithContext<RouterContext>()({
  validateSearch: RootSearch,
  loaderDeps: ({ search }) => ({ run: search.run, conversation: search.conversation }),
  loader: async ({ context: { queryClient }, deps: { run, conversation }, location }) => {
    if (location.pathname === "/sign-in" || location.pathname === "/setup") return;
    const session = await queryClient.ensureQueryData(sessionQuery());
    if (!canReadOverview(session.permissions)) return;
    await Promise.all([
      loadShowsConversations(queryClient).then((shown) =>
        shown ? loadConversations(queryClient, conversation) : undefined,
      ),
      queryClient.ensureQueryData(attentionQuery()),
    ]);
    // The drawer shows its own loading and error states, so the page doesn't wait for its Run.
    if (run !== undefined) void queryClient.prefetchQuery(runDetailQuery(queryClient, run));
  },
  pendingComponent: () => <BootScreen title="usine" description="Loading…" />,
  errorComponent: Unreachable,
  component: Root,
});
