import type { RunFailureNeed } from "@usine/api/needs";
import type { ReactNode } from "react";
import { NoticeActions } from "~/components/display/notice-actions";
import { NeedItem } from "~/components/needs-you/need-item";
import { DropdownMenuItem } from "~/components/ui/dropdown-menu";
import { useOpenRun } from "~/hooks/use-open-run";
import { needOpenFixRunLabel } from "~/lib/needs-you/strings";

type RunFailureAskProps = {
  readonly need: RunFailureNeed;
  readonly dismiss: ReactNode;
};

/**
 * Renders a failed Run with its notice, which names the CI fix Run that took its work and the
 * loop's label change that GitHub refused, if any, and opens the fix Run. The notice's buttons
 * retry the Run, apply the CI labels of a Run whose CI wait ended because CI didn't finish, and pick
 * one of the loop's outcomes for a Run whose report named none that usine could apply; a refusal,
 * such as CI that hasn't passed on the same head, shows beside its button.
 */
export const RunFailureAsk = ({ need, dismiss }: RunFailureAskProps) => {
  const openRun = useOpenRun();
  const fixRun = need.fixRun;
  return (
    <NeedItem
      need={need}
      dismiss={dismiss}
      open={() => openRun(need.runId)}
      actions={
        need.notice.actions.length === 0 ? undefined : (
          <NoticeActions notice={need.notice} variant="outline" />
        )
      }
      menu={
        fixRun !== null && (
          <DropdownMenuItem onClick={() => openRun(fixRun.runId)}>
            {needOpenFixRunLabel}
          </DropdownMenuItem>
        )
      }
    />
  );
};
