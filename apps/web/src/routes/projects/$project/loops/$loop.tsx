import { useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import {
  ConfigurationPending,
  ConfigurationUnavailable,
  useLoopPause,
} from "~/features/configuration/configuration.page";
import { LoopDetail } from "~/features/configuration/components/loops/detail";
import { loopFromParams } from "~/lib/configuration/loops";
import { capabilitiesQuery } from "~/lib/configuration/capabilities";
import { configurationQuery } from "~/lib/configuration/queries";

const Loop = () => {
  const { project, loop } = Route.useParams();
  const { data } = useSuspenseQuery(configurationQuery());
  // The name is resolved once per address, so a refresh that removes the loop keeps the page and
  // its draft on the same loop.
  const address = `${project}/${loop}`;
  const [resolved, setResolved] = useState(() => ({
    address,
    name: loopFromParams(data, project, loop),
  }));
  if (resolved.address !== address)
    setResolved({ address, name: loopFromParams(data, project, loop) });
  const { name } = resolved;
  return (
    <LoopDetail
      key={name}
      project={project}
      name={name}
      configuration={data}
      pause={useLoopPause()}
    />
  );
};

export const Route = createFileRoute("/projects/$project/loops/$loop")({
  // The loop's editor and facts read its stream from the capabilities.
  loader: ({ context }) =>
    Promise.all([
      context.queryClient.ensureQueryData(configurationQuery()),
      context.queryClient.ensureQueryData(capabilitiesQuery()),
    ]),
  pendingComponent: ConfigurationPending,
  errorComponent: ConfigurationUnavailable,
  component: Loop,
});
