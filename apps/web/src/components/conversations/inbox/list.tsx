import { PlusIcon } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import type { ConversationId } from "@usine/core/conversation";
import type { KeyboardEvent } from "react";
import { EmptyList } from "~/components/empty-list";
import { ErrorAlert } from "~/components/error-alert";
import { Button } from "~/components/ui/button";
import { Skeleton } from "~/components/ui/skeleton";
import { Tooltip, TooltipContent, TooltipTrigger } from "~/components/ui/tooltip";
import { FilterMenu } from "~/components/conversations/filter/menu";
import { useConversationFilter } from "~/components/conversations/filter/provider";
import { SetupRequired } from "~/components/conversations/footer";
import { InboxRow } from "~/components/conversations/inbox/row";
import { useArchiveConversation } from "~/hooks/use-archive-conversation";
import { useConversations } from "~/hooks/use-conversations";
import { rejectionMessage } from "~/lib/api";
import { filteredRows } from "~/lib/conversations/filter";
import { conversationStatusQuery, unreadCount } from "~/lib/conversations/queries";
import {
  conversationListLabel,
  emptyListDescription,
  emptyListTitle,
  loadingConversations,
  newConversationLabel,
  unreadCountLabel,
} from "~/lib/conversations/strings";

/** Moves focus between rows with the arrow keys or j and k. */
const moveFocus = (event: KeyboardEvent<HTMLUListElement>) => {
  const step =
    event.key === "ArrowDown" || event.key === "j"
      ? 1
      : event.key === "ArrowUp" || event.key === "k"
        ? -1
        : 0;
  if (step === 0 || event.metaKey || event.ctrlKey || event.altKey) return;
  const rows = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("[data-inbox-row]")];
  const current = rows.findIndex((row) => row === document.activeElement);
  const next = rows[Math.min(rows.length - 1, Math.max(0, current + step))];
  if (next === undefined) return;
  event.preventDefault();
  next.focus();
};

const LoadingRows = () => (
  <div aria-busy="true" aria-label={loadingConversations} className="space-y-1 px-2 py-1">
    {[0, 1, 2].map((index) => (
      <div key={index} className="space-y-2 px-3 py-3">
        <Skeleton className="h-3.5 w-3/4" />
        <Skeleton className="h-3 w-full" />
        <Skeleton className="h-2.5 w-1/3" />
      </div>
    ))}
  </div>
);

type InboxListProps = {
  readonly selected: ConversationId | undefined;
  readonly open: (id: ConversationId) => void;
  /** Starts a new conversation; `undefined` when this member can't start one. */
  readonly start: (() => void) | undefined;
};

/** The inbox's list: each conversation the member can read, latest activity first. */
export const InboxList = ({ selected, open, start }: InboxListProps) => {
  const list = useConversations();
  const status = useQuery(conversationStatusQuery());
  const now = Date.now();
  const archive = useArchiveConversation();
  const { filter, readUnderFilter } = useConversationFilter();
  const all = list.data?.conversations ?? [];
  const rows = filteredRows(all, filter, readUnderFilter);
  const unread = list.data === undefined ? 0 : unreadCount(list.data);
  return (
    <section aria-label={conversationListLabel} className="flex min-h-0 flex-1 flex-col">
      <header className="flex min-h-16 shrink-0 items-center gap-3 border-b px-5 py-3.5 pr-4 @max-3xl/inbox:pr-(--inbox-controls,1rem)">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3">
          <h2 className="text-lg/snug font-semibold">{conversationListLabel}</h2>
          {unread > 0 && (
            <span className="text-sm whitespace-nowrap text-muted-foreground tabular-nums">
              {unreadCountLabel(unread)}
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <FilterMenu />
          {start !== undefined && (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    size="icon"
                    className="shrink-0 pointer-coarse:size-11"
                    aria-label={newConversationLabel}
                    onClick={start}
                  />
                }
              >
                <PlusIcon />
              </TooltipTrigger>
              <TooltipContent side="bottom">{newConversationLabel}</TooltipContent>
            </Tooltip>
          )}
        </div>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain scrollbar-thin">
        {selected === undefined &&
          start === undefined &&
          status.data?.state === "setup-required" && (
            <div className="px-4 pt-4">
              <SetupRequired reason={status.data.reason ?? ""} />
            </div>
          )}
        {archive.isError && (
          <div className="px-4 pt-4">
            <ErrorAlert message={rejectionMessage(archive.error)} />
          </div>
        )}
        {list.isError ? (
          <div className="px-4 pt-4">
            <ErrorAlert message={rejectionMessage(list.error)} />
          </div>
        ) : list.data === undefined ? (
          <LoadingRows />
        ) : all.length === 0 ? (
          <div className="px-4 pt-4">
            <EmptyList
              title={emptyListTitle}
              description={emptyListDescription}
              action={
                start === undefined ? undefined : (
                  <Button size="sm" onClick={start}>
                    {newConversationLabel}
                  </Button>
                )
              }
            />
          </div>
        ) : rows.length === 0 ? (
          <p className="px-5 py-4 text-sm text-muted-foreground">{emptyListTitle}</p>
        ) : (
          <ul className="space-y-0.5 px-2 py-2" onKeyDown={moveFocus}>
            {rows.map((row) => (
              <InboxRow
                key={row.conversation.id}
                row={row}
                selected={row.conversation.id === selected}
                now={now}
                open={open}
                setArchived={(archived) =>
                  archive.mutate({ conversation: row.conversation.id, archived })
                }
              />
            ))}
          </ul>
        )}
      </div>
    </section>
  );
};
