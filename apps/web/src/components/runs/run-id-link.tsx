import { Link } from "@tanstack/react-router";
import type { RepositoryName } from "@usine/core/repository";
import type { RunId } from "@usine/core/run";
import { useProjectLinks } from "~/hooks/use-project-links";

type RunIdLinkProps = { readonly repository: RepositoryName; readonly run: RunId };

/** Links the short ID of a run, of which nothing else is known here, to its run page. */
export const RunIdLink = ({ repository, run }: RunIdLinkProps) => {
  const projectLinks = useProjectLinks();
  return (
    <Link
      {...projectLinks.run(repository, run)}
      className="relative z-10 font-mono text-xs text-primary underline-offset-4 hover:underline"
    >
      {run.slice(0, 8)}
    </Link>
  );
};
