import type { NeedView } from "@usine/api/needs";
import { CaretRightIcon } from "@phosphor-icons/react";
import { DismissNeed } from "~/components/needs-you/dismiss";
import { NeedItem } from "~/components/needs-you/need-item";
import { Button } from "~/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "~/components/ui/collapsible";
import { dismissedAttentionTitle } from "~/lib/needs-you/strings";
import { needContext } from "~/lib/needs-you/context";
import { useOpenRun } from "~/hooks/use-open-run";

type DismissedNeedsProps = { readonly needs: ReadonlyArray<NeedView> };

export const DismissedNeeds = ({ needs }: DismissedNeedsProps) => {
  const openRun = useOpenRun();
  if (needs.length === 0) return null;
  return (
    <Collapsible className="mt-3">
      <CollapsibleTrigger
        render={
          <Button
            tone="muted"
            variant="ghost"
            size="section"
            className="-mx-2 w-fit data-[panel-open]:[&>svg]:rotate-90"
          />
        }
      >
        <CaretRightIcon
          aria-hidden="true"
          className="transition-transform duration-(--duration-fast)"
        />
        {dismissedAttentionTitle} ({needs.length})
      </CollapsibleTrigger>
      <CollapsibleContent>
        <ul className="mt-2.5 divide-y divide-border">
          {needs.map((need) => {
            const { runId } = needContext(need);
            return (
              <NeedItem
                key={need.id}
                need={need}
                open={runId === null ? undefined : () => openRun(runId)}
                actions={<DismissNeed need={need} action="undoDismissNeed" />}
              />
            );
          })}
        </ul>
      </CollapsibleContent>
    </Collapsible>
  );
};
