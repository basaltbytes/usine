import { useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { BindingDetail } from "~/features/configuration/access.page";
import {
  ConfigurationPending,
  ConfigurationUnavailable,
} from "~/features/configuration/configuration.page";
import { configurationQuery } from "~/lib/configuration/queries";
import { membersQuery } from "~/lib/members/queries";

const Binding = () => {
  const { binding } = Route.useParams();
  const { data } = useSuspenseQuery(configurationQuery());
  return <BindingDetail name={binding} configuration={data} />;
};

export const Route = createFileRoute("/projects/$project/access/$binding")({
  loader: ({ context }) =>
    Promise.all([
      context.queryClient.ensureQueryData(configurationQuery()),
      context.queryClient.ensureQueryData(membersQuery()),
    ]),
  pendingComponent: ConfigurationPending,
  errorComponent: ConfigurationUnavailable,
  component: Binding,
});
