import type { NeedView } from "@usine/api/needs";
import { type ReactNode, useState } from "react";
import { NoticeBlock } from "~/components/display/notice";
import { NoticeActions } from "~/components/display/notice-actions";
import { Dialog, DialogContent } from "~/components/ui/dialog";
import { DropdownMenuItem } from "~/components/ui/dropdown-menu";
import { useOpenRun } from "~/hooks/use-open-run";
import { needContext } from "~/lib/needs-you/context";
import { needNoticeLabel } from "~/lib/needs-you/strings";
import { NeedItem } from "./need-item";

type NoticeNeedProps = {
  readonly need: NeedView;
  readonly dismiss: ReactNode;
};

/**
 * Draws a need from its notice and its row's fields alone: its title and sentence, the buttons of
 * its notice, and the run it names. **Explanation** shows the whole notice, with its sentence
 * rendered as Markdown. Needs attention uses it for every kind without a component of its own.
 */
export const NoticeNeed = ({ need, dismiss }: NoticeNeedProps) => {
  const openRun = useOpenRun();
  const [showNotice, setShowNotice] = useState(false);
  const { runId } = needContext(need);
  return (
    <>
      <NeedItem
        need={need}
        dismiss={dismiss}
        open={runId === null ? undefined : () => openRun(runId)}
        actions={
          need.notice.actions.length === 0 ? undefined : (
            <NoticeActions notice={need.notice} variant="ghost" />
          )
        }
        menu={
          <DropdownMenuItem onClick={() => setShowNotice(true)}>{needNoticeLabel}</DropdownMenuItem>
        }
      />
      <Dialog open={showNotice} onOpenChange={setShowNotice}>
        <DialogContent aria-label={need.notice.title} className="max-h-[70dvh] overflow-y-auto">
          {/* Leaves the dialog's close button above the notice. */}
          <div className="pt-6">
            <NoticeBlock notice={need.notice} />
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
};
