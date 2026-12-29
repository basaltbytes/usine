import { type ReactNode, useState } from "react";
import type { CycleBudgetNeed } from "@usine/api/needs";
import { Option } from "effect";
import { NoticeActions } from "~/components/display/notice-actions";
import { taskCard, useOverview } from "~/components/item/identity";
import { DropdownMenuItem, DropdownMenuLinkItem } from "~/components/ui/dropdown-menu";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "~/components/ui/dialog";
import { needDetailsLabel, needOpenItemLabel } from "~/lib/needs-you/strings";
import { NeedItem } from "~/components/needs-you/need-item";
import { PullRequestProgress } from "~/components/needs-you/pull-request-progress";

type CycleBudgetAskProps = {
  readonly need: CycleBudgetNeed;
  readonly dismiss?: ReactNode;
};

/**
 * Renders the cycle budget Ask of an Item with the buttons of its notice, such as Reset cycle
 * budget; resetting the budget does not create a Run.
 */
export const CycleBudgetAsk = ({ need, dismiss }: CycleBudgetAskProps) => {
  const [showDetails, setShowDetails] = useState(false);
  const item = Option.flatMap(taskCard(useOverview(), need.ask.itemKey), ({ items }) =>
    Option.fromNullishOr(items.find(({ itemKey }) => itemKey === need.ask.itemKey)),
  );
  const { notice } = need;
  return (
    <>
      <NeedItem
        need={need}
        item={Option.getOrUndefined(item)}
        dismiss={dismiss}
        facts={<PullRequestProgress need={need} />}
        menu={
          <>
            <DropdownMenuItem onClick={() => setShowDetails(true)}>
              {needDetailsLabel}
            </DropdownMenuItem>
            {Option.isNone(item) && need.itemUrl !== null && (
              <DropdownMenuLinkItem href={need.itemUrl} target="_blank" rel="noreferrer">
                {needOpenItemLabel}
              </DropdownMenuLinkItem>
            )}
          </>
        }
        actions={
          notice.actions.some(({ _tag }) => _tag === "Operation") ? (
            <NoticeActions
              notice={notice}
              variant="outline"
              command={need.itemLabel}
              operationsOnly
            />
          ) : undefined
        }
      />
      <Dialog open={showDetails} onOpenChange={setShowDetails}>
        <DialogContent className="max-h-[70dvh] overflow-y-auto wrap-anywhere">
          <DialogHeader>
            <DialogTitle>{notice.title}</DialogTitle>
            <DialogDescription>{notice.message}</DialogDescription>
          </DialogHeader>
          <PullRequestProgress need={need} />
        </DialogContent>
      </Dialog>
    </>
  );
};
