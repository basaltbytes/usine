import { createFileRoute } from "@tanstack/react-router";
import { ConfigurationEntityId, ConfigurationEntityKind } from "@usine/config/configuration";
import { ProjectId } from "@usine/core/project";
import { Schema } from "effect";
import { missingProjectDescription, ProjectNotFound } from "~/components/project-not-found";
import {
  ConfigurationPending,
  ConfigurationUnavailable,
} from "~/features/configuration/configuration.page";
import { useConfiguredProject } from "~/features/configuration/hooks/configured-project";
import { configurationQuery } from "~/lib/configuration/queries";
import { ConfigurationHistory } from "~/features/configuration/components/editor/history/history";
import { HistoryFilter } from "~/features/configuration/components/editor/history/filter";
import { ConfigurationPage } from "~/features/configuration/components/section";
import { entityKey } from "~/features/configuration/lib/entities";
import { revisionsQuery } from "~/features/configuration/queries";
import { historyCopy } from "~/features/configuration/strings";

const History = () => {
  const { project: id } = Route.useParams();
  const { entity } = Route.useLoaderDeps();
  const { project } = useConfiguredProject(id);
  if (project === undefined) return <ProjectNotFound description={missingProjectDescription(id)} />;
  return (
    <ConfigurationPage
      title={historyCopy.title}
      actions={<HistoryFilter entity={entity} project={project.id} />}
    >
      <ConfigurationHistory
        key={`${project.id}:${entity?.key ?? "all"}`}
        entity={entity}
        project={project.id}
      />
    </ConfigurationPage>
  );
};

const isProjectId = Schema.is(ProjectId);

const Search = Schema.Struct({
  kind: Schema.optionalKey(ConfigurationEntityKind),
  identifier: Schema.optionalKey(ConfigurationEntityId),
}).check(
  Schema.makeFilter(({ kind, identifier }) => (kind === undefined) === (identifier === undefined), {
    message: "History requires both an entity type and name",
  }),
);

export const Route = createFileRoute("/projects/$project/history")({
  validateSearch: Schema.toStandardSchemaV1(Search),
  loaderDeps: ({ search }) => ({
    entity:
      search.kind === undefined || search.identifier === undefined
        ? undefined
        : entityKey(search.kind, search.identifier),
  }),
  loader: ({ context, deps, params }) =>
    Promise.all([
      context.queryClient.ensureQueryData(configurationQuery()),
      // A project ID that isn't a slug names no project, so the page says that it isn't found.
      ...(isProjectId(params.project)
        ? [context.queryClient.ensureInfiniteQueryData(revisionsQuery(deps.entity, params.project))]
        : []),
    ]),
  pendingComponent: ConfigurationPending,
  errorComponent: ConfigurationUnavailable,
  component: History,
});
