import { Markdown } from "~/components/markdown";
import { reasoningLabel } from "~/lib/conversations/strings";
import { ToolGroup } from "~/components/runs/transcript/grouping/tool-group";
import { ToolRow } from "~/components/runs/transcript/tool/tool";
import { MessageScrollerItem, useMessageScroller } from "~/components/ui/message-scroller";
import type { ToolGroupStep } from "~/lib/conversations/timeline";
import { currentCall } from "~/lib/runs/transcript/grouping/summary";
import type { ToolCall } from "~/lib/runs/transcript/model";

/** Returns a handler that stops following the end of the thread before a disclosure opens. */
const useHoldPosition = (messageId: string) => {
  const { scrollToMessage } = useMessageScroller();
  return (open: boolean) => {
    if (open) scrollToMessage(messageId, { align: "nearest", behavior: "instant" });
  };
};

type ConversationToolRowProps = { readonly call: ToolCall };

/** Renders one tool call of a turn as the run reader does: collapsed to its name and subject. */
const ConversationToolRow = ({ call }: ConversationToolRowProps) => {
  const hold = useHoldPosition(call.key);
  return (
    <MessageScrollerItem messageId={call.key} className="[content-visibility:visible]">
      <ToolRow entry={call} data-conversation-tool={call.key} onOpenChange={hold} />
    </MessageScrollerItem>
  );
};

type ConversationToolGroupProps = { readonly group: ToolGroupStep };

/**
 * Renders the tool calls of a turn between two texts as the run reader's group line, with the
 * running call under it while the turn runs.
 */
export const ConversationToolGroup = ({ group }: ConversationToolGroupProps) => {
  const hold = useHoldPosition(group.key);
  return (
    <MessageScrollerItem messageId={group.key} className="[content-visibility:visible]">
      <ToolGroup
        tools={group.calls}
        current={currentCall(group.calls)}
        activityLabel={group.rows.length > group.calls.length ? reasoningLabel : undefined}
        onOpenChange={hold}
      >
        {group.rows.map((row) =>
          row._tag === "Tool" ? (
            <ConversationToolRow key={row.call.key} call={row.call} />
          ) : (
            <MessageScrollerItem key={row.key} inset messageId={row.key}>
              <Markdown className="py-1 pl-5.5 text-sm text-muted-foreground wrap-anywhere">
                {row.text}
              </Markdown>
            </MessageScrollerItem>
          ),
        )}
      </ToolGroup>
    </MessageScrollerItem>
  );
};
