import { Link } from "@tanstack/react-router";
import { Button } from "~/components/ui/button";
import { useWebPages } from "~/hooks/use-web-pages";
import { openWorkerLabel } from "~/lib/needs-you/strings";

type OpenWorkerProps = { readonly worker: string };

/** Links to the worker's configuration page; renders nothing while the essential pages hide it. */
export const OpenWorker = ({ worker }: OpenWorkerProps) =>
  useWebPages() === "all" ? (
    <Button
      variant="ghost"
      nativeButton={false}
      render={<Link to="/configuration/workers/$worker" params={{ worker }} />}
    >
      {openWorkerLabel}
    </Button>
  ) : null;
