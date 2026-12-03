import { createFileRoute, useSearch } from "@tanstack/react-router";
import { ConversationsPage } from "~/features/conversations/conversations.page";
import { loadShowsConversations } from "~/hooks/use-web-pages";
import { conversationsQuery, conversationStatusQuery } from "~/lib/conversations/queries";
import { canReadOverview, sessionQuery } from "~/lib/permissions";

const Conversations = () => {
  const { conversation } = useSearch({ from: "__root__" });
  return <ConversationsPage target={conversation ?? "inbox"} />;
};

export const Route = createFileRoute("/conversations")({
  // A member who can't read the overview sees no shell, and the shell shows Page not shown for a
  // hidden view, so neither loads the inbox.
  loader: async ({ context: { queryClient } }) => {
    const session = await queryClient.ensureQueryData(sessionQuery());
    if (!canReadOverview(session.permissions) || !(await loadShowsConversations(queryClient)))
      return;
    await Promise.all([
      queryClient.ensureQueryData(conversationsQuery()),
      queryClient.ensureQueryData(conversationStatusQuery()),
    ]);
  },
  component: Conversations,
});
