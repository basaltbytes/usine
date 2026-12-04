import { useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { InstanceScope, permits } from "@usine/core/access";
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
    const { permissions } = await queryClient.ensureQueryData(sessionQuery());
    await Promise.all([
      queryClient.ensureQueryData(allowedCallsQuery()),
      // Only an instance admin reads the members, whom the role bindings name.
      permits(permissions, "admin", InstanceScope.make())
        ? queryClient.ensureQueryData(membersQuery())
        : undefined,
    ]);
  },
  component: Access,
});
