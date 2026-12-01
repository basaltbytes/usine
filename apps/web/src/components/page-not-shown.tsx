import { useQuery } from "@tanstack/react-query";
import type { OperatorView } from "~/components/app-sidebar";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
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

/** The conversations' Page not shown, with the reason of the supervisor's status once it reads. */
const ConversationsNotShown = () => {
  const { data } = useQuery(conversationStatusQuery());
  return (
    <Empty>
      <EmptyHeader>
        <EmptyTitle>{pageNotShownCopy.title}</EmptyTitle>
        <EmptyDescription>{pageNotShownCopy.supervisor}</EmptyDescription>
        {data?.reason !== null && data?.reason !== undefined && (
          <EmptyDescription>{data.reason}</EmptyDescription>
        )}
        <EmptyDescription>{pageNotShownCopy.supervisorSetup}</EmptyDescription>
      </EmptyHeader>
    </Empty>
  );
};
