import { createFileRoute } from "@tanstack/react-router";
import { SupervisorPage } from "~/features/configuration/supervisor.page";
import { computersQuery } from "~/lib/conversations/queries";

export const Route = createFileRoute("/configuration/supervisor")({
  loader: ({ context }) => context.queryClient.ensureQueryData(computersQuery()),
  component: SupervisorPage,
});
