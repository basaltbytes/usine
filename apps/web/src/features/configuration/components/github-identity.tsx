import { useQuery } from "@tanstack/react-query";
import { CommandButton } from "~/components/command-palette/button";
import { Badge } from "~/components/ui/badge";
import { gitHubIdentityCopy } from "~/features/configuration/strings";
import { gitHubIdentityQuery } from "~/lib/github-identity";

/**
 * Renders how the instance acts on GitHub, or a button that reads it again when the last read
 * failed. The page doesn't wait for this read, which can need a request to GitHub.
 */
export const GitHubIdentity = () => {
  const { data: identity, isError, isFetching, refetch } = useQuery(gitHubIdentityQuery());
  if (identity === undefined || isError)
    return (
      <span className="inline-flex items-center gap-2">
        <span className="text-muted-foreground">
          {isFetching ? gitHubIdentityCopy.loading : gitHubIdentityCopy.notLoaded}
        </span>
        <CommandButton
          command={gitHubIdentityCopy.checkCommand}
          aria-label={gitHubIdentityCopy.checkCommand}
          variant="ghost"
          size="sm"
          disabled={isFetching}
          onClick={() => void refetch()}
        >
          {gitHubIdentityCopy.check}
        </CommandButton>
      </span>
    );
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <Badge variant="muted-outline">{gitHubIdentityCopy.kind[identity.kind]}</Badge>
      <code className="font-mono text-xs">
        @{identity.login} ({identity.kind === "app" ? identity.app : identity.source})
      </code>
    </span>
  );
};
