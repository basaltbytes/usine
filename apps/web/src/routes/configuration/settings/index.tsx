import { ProviderConnections } from "~/components/providers/connections";
import { useInstanceCan } from "~/lib/permissions";
import { Upgrades } from "~/features/configuration/components/upgrades";
import { useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { upgradeQuery } from "~/features/configuration/queries";
import { configurationQuery } from "~/lib/configuration/queries";
import { UnassignedRepositories } from "~/features/configuration/components/repositories/unassigned";
import { gitHubIdentityQuery } from "~/lib/github-identity";
import { SettingsPage } from "~/features/configuration/settings.page";

const Settings = () => {
  const can = useInstanceCan();
  const { data } = useSuspenseQuery(configurationQuery());
  return (
    <SettingsPage configuration={data}>
      <UnassignedRepositories configuration={data} />
      {can.upgradeStatus.allowed && (
        <>
          <ProviderConnections />
          <Upgrades />
        </>
      )}
    </SettingsPage>
  );
};

export const Route = createFileRoute("/configuration/settings/")({
  loader: ({ context }) =>
    Promise.all([
      context.queryClient.ensureQueryData(upgradeQuery()),
      // The page works without it: its row then offers to read it again.
      context.queryClient.prefetchQuery(gitHubIdentityQuery()),
    ]),
  component: Settings,
});
