import { useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { Schema } from "effect";
import { InstanceAccess } from "~/features/configuration/access.page";
import { configurationQuery } from "~/lib/configuration/queries";
import { allowedCallsQuery } from "~/lib/conversations/queries";
import { membersQuery } from "~/lib/members/queries";
import { sessionQuery } from "~/lib/permissions";

const Access = () => {
  const { data } = useSuspenseQuery(configurationQuery());
  const { member } = Route.useSearch();
  return <InstanceAccess configuration={data} initialMember={member} />;
};

const Search = Schema.Struct({ member: Schema.optionalKey(Schema.String) });

export const Route = createFileRoute("/configuration/access/")({
  validateSearch: Schema.decodeUnknownSync(Search),
  loader: async ({ context: { queryClient } }) => {
    const { can } = await queryClient.ensureQueryData(sessionQuery());
    await Promise.all([
      queryClient.ensureQueryData(allowedCallsQuery()),
      // Only a member who may read the members loads them, whom the role bindings name.
      can.members.allowed ? queryClient.ensureQueryData(membersQuery()) : undefined,
    ]);
  },
  component: Access,
});
