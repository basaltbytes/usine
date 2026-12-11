import type { ReactNode } from "react";
import type { UnconfiguredWorkerNeed } from "@usine/api/needs";
import { useState } from "react";
import { NoticeActions } from "~/components/display/notice-actions";
import { DropdownMenuItem } from "~/components/ui/dropdown-menu";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "~/components/ui/dialog";
import { needDetailsLabel } from "~/lib/needs-you/strings";
import { NeedItem } from "~/components/needs-you/need-item";

type UnconfiguredWorkerAskProps = {
  readonly need: UnconfiguredWorkerNeed;
  readonly dismiss?: ReactNode;
};

/**
 * Renders a Worker removed from the configuration with the buttons of its notice, such as Discard
 * leftovers, which asks for confirmation before it calls.
 */
export const UnconfiguredWorkerAsk = ({ need, dismiss }: UnconfiguredWorkerAskProps) => {
  const [showDetails, setShowDetails] = useState(false);
  const { notice } = need;
  return (
    <>
      <NeedItem
        need={need}
        dismiss={dismiss}
        menu={
          <DropdownMenuItem onClick={() => setShowDetails(true)}>
            {needDetailsLabel}
          </DropdownMenuItem>
        }
        actions={
          notice.actions.length === 0 ? undefined : (
            <NoticeActions notice={notice} variant="outline" command={need.worker} />
          )
        }
      />
      <Dialog open={showDetails} onOpenChange={setShowDetails}>
        <DialogContent className="max-h-[70dvh] overflow-y-auto wrap-anywhere">
          <DialogHeader>
            <DialogTitle>{notice.title}</DialogTitle>
            <DialogDescription>{notice.message}</DialogDescription>
          </DialogHeader>
        </DialogContent>
      </Dialog>
    </>
  );
};
