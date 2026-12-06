import { Array as EffectArray, Schema } from "effect";
import { ProjectId } from "@usine/core/project";
import { projectTasksQuery } from "~/lib/tasks/queries";
import { RepositoryFilter } from "~/components/repository-filter";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { Navigate, useNavigate } from "@tanstack/react-router";
import type { ItemNumber } from "@usine/core/item";
import type { RepositoryName } from "@usine/core/repository";
import { OperatorHttpError } from "@usine/orchestrator/operator/http";
import type { ReactNode } from "react";
import { TaskNotFound } from "~/features/tasks/components/not-found";
import { ErrorAlert } from "~/components/error-alert";
import { useOpenRun } from "~/hooks/use-open-run";
import { overviewQuery, projectId, projectForRepository } from "~/lib/overview";
import { TaskHeader } from "~/features/tasks/components/header";
import { TaskPullRequests } from "~/features/tasks/components/pull-requests";
import { taskQuery } from "~/lib/tasks/queries";
import { TaskHistory } from "~/features/tasks/components/history/history";
import { ItemBody, TaskResult } from "~/features/tasks/components/result";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "~/components/ui/tabs";
import { cn } from "~/lib/utils";
import { filesTab, issueTab, resultTab, walkthroughTab } from "~/features/tasks/strings";
import { walkthroughsOf } from "~/features/tasks/lib/outputs";
import { TaskWalkthrough } from "~/features/tasks/components/walkthrough/walkthrough";
import { TaskOutputs } from "~/features/tasks/components/outputs/outputs";

type TaskLayoutProps = { readonly children: ReactNode };

const TaskLayout = ({ children }: TaskLayoutProps) => (
  <main className="px-4 pt-5 pb-10 md:px-5">
    <div className="flex flex-col gap-8">{children}</div>
  </main>
);

/** A tab of the task page, as the `tab` search parameter names it. */
export const TaskTab = Schema.Literals(["walkthrough", "result", "files", "issue"]);
export type TaskTab = typeof TaskTab.Type;

type TaskPageProps = {
  readonly repository: RepositoryName;
  readonly number: ItemNumber;
  /** The tab in the URL; without one, the page opens on the walkthrough if there is one. */
  readonly tab: TaskTab | undefined;
  /** The walkthrough section in the URL. */
  readonly section: string | undefined;
  readonly onTabChange: (tab: TaskTab) => void;
  readonly onSectionChange: (section: string) => void;
};

export const TaskPage = ({
  repository,
  number,
  tab,
  section,
  onTabChange,
  onSectionChange,
}: TaskPageProps) => {
  const { data: overview } = useSuspenseQuery(overviewQuery());
  const summary = projectForRepository(overview.projects, repository);
  const projectOptions = projectTasksQuery(
    summary === undefined ? ProjectId.make("missing") : projectId(summary),
  );
  const full = useQuery({ ...projectOptions, enabled: summary !== undefined });
  const project = full.data ?? summary;
  const navigate = useNavigate();
  const openRun = useOpenRun();
  const task = useSuspenseQuery(taskQuery(repository, number));
  if (Schema.is(OperatorHttpError)(task.error) && task.error.error === "BoardItemNotFoundError")
    return <TaskNotFound repository={repository} number={String(number)} />;
  const failure = task.isError && (
    <ErrorAlert
      className="max-w-3xl"
      title="Could not refresh the task"
      message={task.error.message}
    />
  );
  const view = task.data;
  if (view.number !== number && project !== undefined)
    return (
      <Navigate
        to="/projects/$project/tasks/$number"
        params={{ project: projectId(project), number: String(view.number) }}
        search={(previous) => ({ ...previous, repository })}
        replace
      />
    );
  const issue = view.items.find(({ kind }) => kind === "issue");
  const pullRequests = view.items.filter(({ kind }) => kind === "pr").length;
  const walkthroughs = walkthroughsOf(view);
  const hasWalkthrough = EffectArray.isReadonlyArrayNonEmpty(walkthroughs);
  const hasIssueTab = issue !== undefined && pullRequests > 0;
  // A walkthrough lists the files of its pull request with their diffs, so it replaces Files. Files
  // stays while the walkthrough can't stand in for it: the newest one is behind the pull request's
  // head, or the task has more than one pull request.
  const hasFilesTab =
    pullRequests > 0 && !(hasWalkthrough && pullRequests === 1 && !walkthroughs[0].stale);
  const available = (candidate: TaskTab) =>
    candidate === "result" ||
    (candidate === "walkthrough" && hasWalkthrough) ||
    (candidate === "files" && hasFilesTab) ||
    (candidate === "issue" && hasIssueTab);
  // The walkthrough is the best way to review the code, so a task with one opens on it.
  const current: TaskTab =
    tab !== undefined && available(tab) ? tab : hasWalkthrough ? "walkthrough" : "result";
  return (
    <TaskLayout>
      {project !== undefined && project.repositories.length > 1 && (
        <RepositoryFilter
          repositories={project.repositories}
          value={repository}
          onChange={(repository) =>
            void navigate({
              to: "/projects/$project/tasks",
              params: { project: projectId(project) },
              search: { repository },
            })
          }
        />
      )}
      {failure}
      {project !== undefined && (
        <TaskHeader task={view} project={project} disabled={overview._tag === "NeedsSetup"} />
      )}
      <Tabs value={current} onValueChange={(next: TaskTab) => onTabChange(next)}>
        <TabsList className={cn(pullRequests === 0 && !hasWalkthrough && "hidden")}>
          {hasWalkthrough && <TabsTrigger value="walkthrough">{walkthroughTab}</TabsTrigger>}
          <TabsTrigger value="result">{resultTab}</TabsTrigger>
          {hasFilesTab && (
            <TabsTrigger value="files">
              {filesTab}
              {pullRequests > 1 && <span className="tabular-nums">{pullRequests}</span>}
            </TabsTrigger>
          )}
          {hasIssueTab && <TabsTrigger value="issue">{issueTab(issue.number)}</TabsTrigger>}
        </TabsList>
        {hasWalkthrough && (
          <TabsContent value="walkthrough">
            <TaskWalkthrough
              task={view}
              walkthroughs={walkthroughs}
              section={section}
              onSectionChange={onSectionChange}
            />
          </TabsContent>
        )}
        <TabsContent value="result">
          <div
            className={cn("flex flex-col gap-8", (pullRequests > 0 || hasWalkthrough) && "pt-3")}
          >
            {issue !== undefined && pullRequests === 0 ? (
              <ItemBody task={view} item={issue} folds />
            ) : (
              <TaskResult task={view} />
            )}
            <TaskOutputs task={view} openRun={openRun} />
            <TaskHistory task={view} openRun={openRun} />
          </div>
        </TabsContent>
        {hasFilesTab && (
          <TabsContent value="files">
            <div className="pt-3">
              <TaskPullRequests
                task={view}
                project={project === undefined ? undefined : projectId(project)}
              />
            </div>
          </TabsContent>
        )}
        {hasIssueTab && (
          <TabsContent value="issue">
            <div className="pt-3">
              <ItemBody task={view} item={issue} folds={false} />
            </div>
          </TabsContent>
        )}
      </Tabs>
    </TaskLayout>
  );
};
