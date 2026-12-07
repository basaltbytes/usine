import type { ReactNode } from "react";
import { useState } from "react";
import { ArrowSquareOutIcon } from "@phosphor-icons/react";
import { accessProblemCopy } from "@usine/github/diagnosis";
import type { GitHubAccessCheckFailedNeed, GitHubAccessNeed } from "@usine/orchestrator/operator";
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
import {
  checkAccess,
  checkingAccess,
  needCopy,
  needDetailsLabel,
  opensInNewTab,
} from "~/lib/needs-you/strings";
import { NeedItem } from "./need-item";

type FixLinkProps = {
  readonly link: { readonly label: string; readonly url: string };
  readonly variant: "ghost" | "outline";
};

/** The GitHub page or guide section where the operator fixes the problem, in a new tab. */
const FixLink = ({ link, variant }: FixLinkProps) => (
  <ButtonAnchor variant={variant} href={link.url} target="_blank" rel="noreferrer">
    {link.label}
    <ArrowSquareOutIcon aria-hidden="true" />
    <span className="sr-only">{opensInNewTab}</span>
  </ButtonAnchor>
);

type GitHubAccessAskProps = {
  readonly need: GitHubAccessNeed | GitHubAccessCheckFailedNeed;
  readonly dismiss?: ReactNode;
};

/**
 * Names a GitHub access problem with its fix and the link to the page where the operator fixes
 * it, or says that the checks fail. An instance admin can run the check again.
 */
export const GitHubAccessAsk = ({ need, dismiss }: GitHubAccessAskProps) => {
  const admin = useCan("admin");
  const check = useGitHubAccessCheck();
  const [showDetails, setShowDetails] = useState(false);
  // Neither need names a harness.
  const copy = needCopy(need, (harness) => harness);
  const fix =
    need._tag === "GitHubAccessNeed"
      ? Option.getOrUndefined(accessProblemCopy(need.problem).link)
      : undefined;
  return (
    <>
      <NeedItem
        copy={copy}
        heading={copy.title}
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
            <DialogTitle>{copy.title}</DialogTitle>
            <DialogDescription>{copy.detail}</DialogDescription>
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
