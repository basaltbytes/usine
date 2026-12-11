import type { SourceFailureNeed } from "@usine/api/needs";
import type { ReactNode } from "react";
import { useState } from "react";
import { Markdown } from "~/components/markdown";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "~/components/ui/dialog";
import { DropdownMenuItem } from "~/components/ui/dropdown-menu";
import { needDetailsLabel } from "~/lib/needs-you/strings";
import { NeedItem } from "./need-item";
import { NoticeActions } from "~/components/display/notice-actions";
import { SeverityIcon } from "~/components/display/severity-icon";

type SourceFailureAskProps = {
  readonly need: SourceFailureNeed;
  readonly dismiss?: ReactNode;
};

/**
 * A failure that a plugin's source reported, or that the core reported about a plugin, drawn from
 * its notice: the severity's icon, the title, and a button for each of its repairs that opens an
 * address; a repair that names an operation has no button until the operations route exists
 * (#1633). **Details** shows the sentence, which the server built as Markdown, with the same
 * buttons.
 */
export const SourceFailureAsk = ({ need, dismiss }: SourceFailureAskProps) => {
  const [showDetails, setShowDetails] = useState(false);
  const { notice } = need;
  const repairs = notice.actions.length > 0;
  return (
    <>
      <NeedItem
        need={need}
        dismiss={dismiss}
        actions={repairs ? <NoticeActions notice={notice} variant="ghost" /> : undefined}
        menu={
          <DropdownMenuItem onClick={() => setShowDetails(true)}>
            {needDetailsLabel}
          </DropdownMenuItem>
        }
      />
      <Dialog open={showDetails} onOpenChange={setShowDetails}>
        <DialogContent className="max-h-[70dvh] overflow-y-auto wrap-anywhere">
          <DialogHeader>
            <div className="flex items-center gap-1.5">
              <SeverityIcon severity={notice.severity} />
              <DialogTitle>{notice.title}</DialogTitle>
            </div>
            <DialogDescription render={<div />}>
              <Markdown>{notice.message}</Markdown>
            </DialogDescription>
          </DialogHeader>
          {repairs && (
            <DialogFooter>
              <NoticeActions notice={notice} variant="outline" />
            </DialogFooter>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
};
