import { useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { ProjectId } from "@usine/core/project";
import { OperatorHttpError } from "@usine/orchestrator/operator/http";
import { Schema } from "effect";
import { missingProjectDescription, ProjectNotFound } from "~/components/project-not-found";
import { RouteError, RoutePending } from "~/components/route-status";
import { LaneSetup } from "~/features/projects/lanes.page";
import { projectQuery } from "~/features/projects/queries";

const LanesRoute = () => {
  const { project: slug } = Route.useParams();
  const navigate = Route.useNavigate();
  const { data: project, error } = useSuspenseQuery(projectQuery(ProjectId.make(slug)));
  const id = project.id;
  if (
    (Schema.is(OperatorHttpError)(error) && error.error === "BoardProjectNotFoundError") ||
    id === undefined
  )
    return <ProjectNotFound description={missingProjectDescription(slug)} />;
  return (
    <LaneSetup
      project={{ ...project, id }}
      onDone={() => void navigate({ to: "/projects/$project", params: { project: id } })}
    />
  );
};

export const Route = createFileRoute("/projects/$project/lanes")({
  loader: ({ context, params }) =>
    context.queryClient.ensureQueryData(projectQuery(ProjectId.make(params.project))),
  pendingComponent: RoutePending,
  errorComponent: RouteError,
  component: LanesRoute,
});
