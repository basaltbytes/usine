import { Link } from "@tanstack/react-router";
import type { WorkerName } from "@usine/core/worker";
import { Button } from "~/components/ui/button";
import { useShowsView } from "~/hooks/use-web-pages";
import { openWorkerLabel } from "~/lib/needs-you/strings";

type OpenWorkerProps = { readonly worker: WorkerName };

/** Links to the worker's configuration page; renders nothing while the web UI hides configuration. */
export const OpenWorker = ({ worker }: OpenWorkerProps) =>
  useShowsView("configuration") ? (
    <Button
      variant="ghost"
      nativeButton={false}
      render={<Link to="/configuration/workers/$worker" params={{ worker }} />}
    >
      {openWorkerLabel}
    </Button>
  ) : null;
