import { createFileRoute } from "@tanstack/react-router";
import { Schema } from "effect";
import { missingProjectDescription, ProjectNotFound } from "~/components/project-not-found";
import {
  ConfigurationPending,
  ConfigurationUnavailable,
} from "~/features/configuration/configuration.page";
import { useConfiguredProject } from "~/features/configuration/hooks/configured-project";
import { capabilitiesQuery, streamNamed } from "~/lib/configuration/capabilities";
import { configurationQuery } from "~/lib/configuration/queries";
import { useLoopPause } from "~/features/configuration/configuration.page";
import { LoopsFlow } from "~/features/configuration/components/loops/flow/flow";
import { LoopsList } from "~/features/configuration/components/loops/list";
import { entityKey } from "~/features/configuration/lib/entities";
import { projectLoops } from "~/features/configuration/lib/flow/graph";
import { entityQuery } from "~/features/configuration/queries";

const Loops = () => {
  const { project: id } = Route.useParams();
  const { view } = Route.useSearch();
  const { configuration, project } = useConfiguredProject(id);
  const pause = useLoopPause();
  if (project === undefined) return <ProjectNotFound description={missingProjectDescription(id)} />;
  return view === "list" ? (
    <LoopsList configuration={configuration} project={project} pause={pause} />
  ) : (
    // Drafts belong to one project: another project starts without them.
    <LoopsFlow key={project.id} configuration={configuration} project={project} pause={pause} />
  );
};

const Search = Schema.Struct({ view: Schema.optionalKey(Schema.Literals(["list", "flow"])) });

export const Route = createFileRoute("/projects/$project/loops/")({
  validateSearch: Schema.toStandardSchemaV1(Search),
  loaderDeps: ({ search }) => search,
  // The Flow view reads the project, the streams, and every item loop of the project; reading them
  // here avoids a waterfall.
  loader: async ({ context, deps, params }) => {
    const [configuration, { streams }] = await Promise.all([
      context.queryClient.ensureQueryData(configurationQuery()),
      context.queryClient.ensureQueryData(capabilitiesQuery()),
    ]);
    const project = configuration.projects.find(({ id }) => id === params.project);
    if (deps.view === "list" || project === undefined) return;
    await Promise.all(
      [
        entityKey("project", project.id),
        ...projectLoops(configuration, project)
          .filter(({ stream }) => streamNamed(streams, stream)?.subject === "item")
          .map(({ name }) => entityKey("loop", name)),
      ].map((key) => context.queryClient.prefetchQuery(entityQuery(key))),
    );
  },
  pendingComponent: ConfigurationPending,
  errorComponent: ConfigurationUnavailable,
  component: Loops,
});
