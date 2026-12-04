import { useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { ProjectId } from "@usine/core/project";
import { Schema } from "effect";
import { useLoopPause } from "~/features/configuration/configuration.page";
import { LoopsFlow } from "~/features/configuration/components/loops/flow/flow";
import { LoopsList } from "~/features/configuration/components/loops/list";
import { entityKey } from "~/features/configuration/lib/entities";
import { flowProject, projectLoops } from "~/features/configuration/lib/flow/graph";
import { entityQuery } from "~/features/configuration/queries";
import { configurationQuery } from "~/lib/configuration/queries";

const Loops = () => {
  const { view, project } = Route.useSearch();
  const { data } = useSuspenseQuery(configurationQuery());
  const pause = useLoopPause();
  return view === "flow" && data.projects.length > 0 ? (
    <LoopsFlow configuration={data} project={project} />
  ) : (
    <LoopsList configuration={data} pause={pause} />
  );
};

const Search = Schema.Struct({
  view: Schema.optionalKey(Schema.Literal("flow")),
  project: Schema.optionalKey(ProjectId),
});

export const Route = createFileRoute("/configuration/loops/")({
  validateSearch: Schema.toStandardSchemaV1(Search),
  loaderDeps: ({ search }) => search,
  // The Flow view reads every issue and pull request loop; reading them here avoids a waterfall.
  loader: async ({ context, deps }) => {
    if (deps.view !== "flow") return;
    const configuration = await context.queryClient.ensureQueryData(configurationQuery());
    const project = flowProject(configuration, deps.project);
    if (project === undefined) return;
    await Promise.all(
      projectLoops(configuration, project)
        .filter(({ stream }) => stream !== "schedule")
        .map(({ name }) => context.queryClient.prefetchQuery(entityQuery(entityKey("loop", name)))),
    );
  },
  component: Loops,
});
