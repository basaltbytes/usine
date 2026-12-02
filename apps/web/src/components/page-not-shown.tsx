import { WarningIcon } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import type { OperatorView } from "~/components/app-sidebar";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "~/components/ui/empty";
import { conversationStatusQuery } from "~/lib/conversations/queries";
import { pageNotShownCopy } from "~/lib/strings";

type PageNotShownProps = {
  /** The hidden view. */
  readonly view: OperatorView;
};

/**
 * Renders in place of a page that `settings.web_pages: essential` hides, and names the way back:
 * for the conversations, the supervisor's status and `/setup`; otherwise the setting's command.
 */
export const PageNotShown = ({ view }: PageNotShownProps) =>
  view === "conversations" ? (
    <ConversationsNotShown />
  ) : (
    <Empty>
      <EmptyHeader>
        <EmptyTitle>{pageNotShownCopy.title}</EmptyTitle>
        <EmptyDescription>{pageNotShownCopy.description}</EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        <code className="font-mono text-xs">{pageNotShownCopy.command}</code>
      </EmptyContent>
    </Empty>
  );

/**
 * The conversations' Page not shown: that the supervisor isn't ready, the reason of its status once
 * that reads, and where an admin sets it up.
 */
const ConversationsNotShown = () => {
  const { data } = useQuery(conversationStatusQuery());
  return (
    <Empty>
      <EmptyHeader>
        <EmptyMedia>
          <WarningIcon aria-hidden="true" weight="fill" className="size-5 text-warning" />
        </EmptyMedia>
        <EmptyTitle>{pageNotShownCopy.supervisor}</EmptyTitle>
        {data?.reason !== null && data?.reason !== undefined && (
          <EmptyDescription>{data.reason}</EmptyDescription>
        )}
        <EmptyDescription>{pageNotShownCopy.supervisorSetup}</EmptyDescription>
      </EmptyHeader>
    </Empty>
  );
};
