import type { ReactNode } from "react";
import { useState } from "react";
import type { GitHubAccessCheckFailedNeed, GitHubAccessNeed } from "@usine/api/needs";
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
import { useInstanceCan } from "~/lib/permissions";
import { checkAccess, checkingAccess, needDetailsLabel } from "~/lib/needs-you/strings";
import { NeedItem } from "./need-item";
import { NoticeActions } from "./notice-actions";

type GitHubAccessAskProps = {
  readonly need: GitHubAccessNeed | GitHubAccessCheckFailedNeed;
  readonly dismiss?: ReactNode;
};

/**
 * Names a GitHub access problem with its fix and the link to the page where the operator fixes
 * it, or says that the checks fail. An instance admin can run the check again.
 */
export const GitHubAccessAsk = ({ need, dismiss }: GitHubAccessAskProps) => {
  const can = useInstanceCan();
  const check = useGitHubAccessCheck();
  const [showDetails, setShowDetails] = useState(false);
  const { notice } = need;
  return (
    <>
      <NeedItem
        need={need}
        heading={notice.title}
        dismiss={dismiss}
        {...(need._tag === "GitHubAccessCheckFailedNeed" ? { since: need.since } : {})}
        description={check.isPending ? checkingAccess : null}
        error={check.isError ? check.error.message : null}
        actions={
          notice.actions.length === 0 ? undefined : (
            <NoticeActions notice={notice} variant="ghost" />
          )
        }
        menu={
          <>
            <DropdownMenuItem onClick={() => setShowDetails(true)}>
              {needDetailsLabel}
            </DropdownMenuItem>
            {can.checkGitHubAccess.allowed && (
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
            <DialogTitle>{notice.title}</DialogTitle>
            <DialogDescription>{notice.message}</DialogDescription>
          </DialogHeader>
          {notice.actions.length > 0 && (
            <DialogFooter>
              <NoticeActions notice={notice} variant="outline" />
            </DialogFooter>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
};
