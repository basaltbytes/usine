import { Schema } from "effect";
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
import { filesTab, issueTab, resultTab } from "~/features/tasks/strings";

type TaskLayoutProps = { readonly children: ReactNode };

const TaskLayout = ({ children }: TaskLayoutProps) => (
  <main className="px-4 pt-5 pb-10 md:px-5">
    <div className="flex max-w-5xl flex-col gap-8">{children}</div>
  </main>
);

type TaskPageProps = {
  readonly repository: RepositoryName;
  readonly number: ItemNumber;
};

export const TaskPage = ({ repository, number }: TaskPageProps) => {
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
      <Tabs defaultValue="result">
        <TabsList className={cn(pullRequests === 0 && "hidden")}>
          <TabsTrigger value="result">{resultTab}</TabsTrigger>
          {pullRequests > 0 && (
            <TabsTrigger value="files">
              {filesTab}
              {pullRequests > 1 && <span className="tabular-nums">{pullRequests}</span>}
            </TabsTrigger>
          )}
          {issue !== undefined && pullRequests > 0 && (
            <TabsTrigger value="issue">{issueTab(issue.number)}</TabsTrigger>
          )}
        </TabsList>
        <TabsContent value="result">
          <div className={cn("flex flex-col gap-8", pullRequests > 0 && "pt-3")}>
            {issue !== undefined && pullRequests === 0 ? (
              <ItemBody task={view} item={issue} folds />
            ) : (
              <TaskResult task={view} />
            )}
            <TaskHistory task={view} openRun={openRun} />
          </div>
        </TabsContent>
        <TabsContent value="files">
          <div className="pt-3">
            <TaskPullRequests
              task={view}
              project={project === undefined ? undefined : projectId(project)}
            />
          </div>
        </TabsContent>
        {issue !== undefined && pullRequests > 0 && (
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
