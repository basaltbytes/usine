import { useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { PluginDetail } from "~/features/configuration/components/plugins/detail";
import { pluginsQuery } from "~/features/configuration/queries";

const Plugin = () => {
  const { plugin } = Route.useParams();
  const { data } = useSuspenseQuery(pluginsQuery());
  return <PluginDetail name={plugin} view={data} />;
};

export const Route = createFileRoute("/configuration/plugins/$plugin")({
  loader: ({ context }) => context.queryClient.ensureQueryData(pluginsQuery()),
  component: Plugin,
});
