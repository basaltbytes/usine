import type { ReactNode } from "react";
import { useState } from "react";
import { accessProblemCopy } from "@usine/github/diagnosis";
import type { GitHubAccessNeed } from "@usine/orchestrator/operator";
import { Option } from "effect";
import { ButtonAnchor } from "~/components/button-link";
import { DropdownMenuItem } from "~/components/ui/dropdown-menu";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "~/components/ui/dialog";
import { useGitHubAccessCheck } from "~/hooks/use-github-access-check";
import { useCan } from "~/lib/permissions";
import { checkAccess, checkingAccess, needDetailsLabel } from "~/lib/needs-you/strings";
import { NeedItem } from "./need-item";

type FixLinkProps = {
  readonly link: { readonly label: string; readonly url: string };
  readonly variant: "ghost" | "outline";
};

/** The GitHub page or guide section where the operator fixes the problem, in a new tab. */
const FixLink = ({ link, variant }: FixLinkProps) => (
  <ButtonAnchor variant={variant} href={link.url} target="_blank" rel="noreferrer">
    {link.label}
  </ButtonAnchor>
);

type GitHubAccessAskProps = {
  readonly need: GitHubAccessNeed;
  readonly dismiss?: ReactNode;
};

/**
 * Names a GitHub access problem with its fix and the link to the page where the operator fixes
 * it. An instance admin can run the check again.
 */
export const GitHubAccessAsk = ({ need, dismiss }: GitHubAccessAskProps) => {
  const admin = useCan("admin");
  const check = useGitHubAccessCheck();
  const [showDetails, setShowDetails] = useState(false);
  const { title, detail, link } = accessProblemCopy(need.problem);
  const fix = Option.getOrUndefined(link);
  return (
    <>
      <NeedItem
        copy={{ title, detail, repository: null, runId: null }}
        heading={title}
        dismiss={dismiss}
        description={check.isPending ? checkingAccess : null}
        error={check.isError ? check.error.message : null}
        actions={fix === undefined ? undefined : <FixLink link={fix} variant="ghost" />}
        menu={
          <>
            <DropdownMenuItem onClick={() => setShowDetails(true)}>
              {needDetailsLabel}
            </DropdownMenuItem>
            {admin && (
              <DropdownMenuItem disabled={check.isPending} onClick={() => check.mutate()}>
                {check.isPending ? checkingAccess : checkAccess}
              </DropdownMenuItem>
            )}
          </>
        }
      />
      <Dialog open={showDetails} onOpenChange={setShowDetails}>
        <DialogContent className="max-h-[70dvh] overflow-y-auto wrap-anywhere">
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>{detail}</DialogDescription>
          </DialogHeader>
          {fix !== undefined && (
            <DialogFooter>
              <FixLink link={fix} variant="outline" />
            </DialogFooter>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
};
