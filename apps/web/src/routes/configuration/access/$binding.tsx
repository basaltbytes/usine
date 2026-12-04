import { useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { BindingDetail } from "~/features/configuration/access.page";
import { configurationQuery } from "~/lib/configuration/queries";
import { membersQuery } from "~/lib/members/queries";

const Binding = () => {
  const { binding } = Route.useParams();
  const { data } = useSuspenseQuery(configurationQuery());
  return <BindingDetail name={binding} configuration={data} />;
};

export const Route = createFileRoute("/configuration/access/$binding")({
  loader: ({ context }) => context.queryClient.ensureQueryData(membersQuery()),
  component: Binding,
});
