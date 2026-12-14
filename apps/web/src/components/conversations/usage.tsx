import { CoinsIcon } from "@phosphor-icons/react";
import { useState } from "react";
import { PageFact } from "~/components/page";
import { Button } from "~/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "~/components/ui/tooltip";
import { usageLabels } from "~/lib/conversations/strings";
import type { Turn } from "~/lib/conversations/timeline";
import { conversationUsage } from "~/lib/conversations/usage";

type ConversationUsageProps = { readonly turns: ReadonlyArray<Turn> };

export const ConversationUsage = ({ turns }: ConversationUsageProps) => {
  const [open, setOpen] = useState(false);
  const usage = conversationUsage(turns);
  if (usage === undefined) return null;
  const labels = usageLabels(usage);
  return (
    <PageFact icon={CoinsIcon}>
      <Tooltip open={open} onOpenChange={setOpen}>
        <TooltipTrigger
          render={<Button variant="inline-link" size="text" className="min-w-0 shrink" />}
          aria-description={labels.detail}
          closeOnClick={false}
          onClick={() => setOpen(true)}
        >
          <span className="flex flex-wrap gap-x-3 text-left text-xs whitespace-normal tabular-nums">
            <span>{labels.total}</span>
            <span className="text-muted-foreground">{labels.lastTurn}</span>
          </span>
        </TooltipTrigger>
        <TooltipContent side="bottom" align="start">
          {labels.detail}
        </TooltipContent>
      </Tooltip>
    </PageFact>
  );
};
