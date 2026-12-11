import { useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { PluginsList } from "~/features/configuration/components/plugins/list";
import { pluginsQuery } from "~/features/configuration/queries";

const Plugins = () => {
  const { data } = useSuspenseQuery(pluginsQuery());
  return <PluginsList view={data} />;
};

export const Route = createFileRoute("/configuration/plugins/")({
  loader: ({ context }) => context.queryClient.ensureQueryData(pluginsQuery()),
  component: Plugins,
});
