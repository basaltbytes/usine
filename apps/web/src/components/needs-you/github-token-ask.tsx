import type { ReactNode } from "react";
import { useState } from "react";
import type { GitHubTokenNeed } from "@usine/api/needs";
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
import { NoticeActions } from "./notice-actions";

type GitHubTokenAskProps = {
  readonly need: GitHubTokenNeed;
  readonly dismiss?: ReactNode;
};

/**
 * The GitHub token entry that replaces the polls that fail for the token, with its title and since
 * when. **Details** shows the whole message, with a button for each address it holds, such as a
 * SAML authorization link, that opens it in a new tab.
 */
export const GitHubTokenAsk = ({ need, dismiss }: GitHubTokenAskProps) => {
  const [showDetails, setShowDetails] = useState(false);
  const { notice } = need;
  return (
    <>
      <NeedItem
        need={need}
        heading={notice.title}
        since={need.since}
        dismiss={dismiss}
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
