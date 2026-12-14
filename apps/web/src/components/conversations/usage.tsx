import { CoinsIcon } from "@phosphor-icons/react";
import { PageFact } from "~/components/page";
import { Button } from "~/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "~/components/ui/popover";
import { conversationUsageLabel, usageLabels } from "~/lib/conversations/strings";
import type { Usage } from "~/lib/conversations/usage";

type ConversationUsageProps = { readonly usage: Usage | undefined };

export const ConversationUsage = ({ usage }: ConversationUsageProps) => {
  if (usage === undefined) return null;
  const labels = usageLabels(usage);
  return (
    <PageFact icon={CoinsIcon}>
      <Popover>
        <PopoverTrigger
          render={<Button variant="inline-link" size="text" className="min-w-0 shrink" />}
          aria-description={labels.detail}
          openOnHover
          delay={100}
        >
          <span className="flex flex-wrap gap-x-3 text-left text-xs whitespace-normal tabular-nums">
            <span>{labels.total}</span>
            <span className="text-muted-foreground">{labels.lastTurn}</span>
          </span>
        </PopoverTrigger>
        <PopoverContent variant="usage" align="start" aria-label={conversationUsageLabel}>
          <div className="whitespace-pre-line tabular-nums">{labels.detail}</div>
        </PopoverContent>
      </Popover>
    </PageFact>
  );
};
