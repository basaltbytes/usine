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
import { needDetailsLabel } from "~/lib/needs-you/strings";
import { NeedItem } from "./need-item";
import { NoticeActions } from "~/components/display/notice-actions";

type GitHubAccessAskProps = {
  readonly need: GitHubAccessNeed | GitHubAccessCheckFailedNeed;
  readonly dismiss?: ReactNode;
};

/**
 * Names a GitHub access problem with its fix and the link to the page where the operator fixes
 * it, or says that the checks fail. The notice's buttons open that page and check GitHub access
 * again.
 */
export const GitHubAccessAsk = ({ need, dismiss }: GitHubAccessAskProps) => {
  const [showDetails, setShowDetails] = useState(false);
  const { notice } = need;
  return (
    <>
      <NeedItem
        need={need}
        dismiss={dismiss}
        actions={
          notice.actions.length === 0 ? undefined : (
            <NoticeActions notice={notice} variant="ghost" />
          )
        }
        menu={
          <DropdownMenuItem onClick={() => setShowDetails(true)}>
            {needDetailsLabel}
          </DropdownMenuItem>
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
