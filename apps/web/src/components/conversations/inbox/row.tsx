import { DotsThreeIcon } from "@phosphor-icons/react";
import type { ConversationId } from "@usine/core/conversation";
import { DateTime } from "effect";
import { useRef } from "react";
import { StateMark } from "~/components/status-badge";
import { TextTooltip } from "~/components/text-tooltip";
import { Button } from "~/components/ui/button";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "~/components/ui/context-menu";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "~/components/ui/dropdown-menu";
import { useScopeName } from "~/hooks/use-conversation-access";
import type { ConversationRow } from "~/lib/conversations/queries";
import {
  archiveLabel,
  conversationActionsLabel,
  failedLabel,
  queuedLabel,
  runningLabel,
  unarchiveLabel,
  unreadLabel,
} from "~/lib/conversations/strings";
import { elapsedLabel, timestampLabel } from "~/lib/strings";
import { cn } from "~/lib/utils";

/** The last turn's state when the row shows it: only while it waits, runs, or has failed. */
const shownState = (row: ConversationRow) => {
  switch (row.lastTurn?.state._tag) {
    case "Queued":
      return { state: "Queued", label: queuedLabel };
    case "Running":
      return { state: "Running", label: runningLabel };
    case "Failed":
      return { state: "Failed", label: failedLabel };
    default:
      return undefined;
  }
};

type InboxRowProps = {
  readonly row: ConversationRow;
  readonly selected: boolean;
  readonly now: number;
  readonly open: (id: ConversationId) => void;
  readonly setArchived: (archived: boolean) => void;
};

/** One conversation of the inbox's list, with its menu for a signed-in member. */
export const InboxRow = ({ row, selected, now, open, setArchived }: InboxRowProps) => {
  const { conversation } = row;
  const scope = useScopeName(conversation.scope);
  const item = useRef<HTMLLIElement>(null);
  const focusAfter = useRef<HTMLElement>(null);
  const activity = DateTime.formatIso(row.lastActivity);
  const unread = row.unread === true;
  const state = shownState(row);
  const content = (
    <button
      type="button"
      data-inbox-row={conversation.id}
      aria-current={selected ? "true" : undefined}
      onClick={() => open(conversation.id)}
      className={cn(
        "grid w-full min-w-0 grid-cols-[0.5rem_minmax(0,1fr)_auto] items-baseline gap-x-2.5 gap-y-0.5 rounded-md px-3 py-2.5 text-left outline-none select-none",
        "transition-colors duration-100 hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-inset active:bg-muted/70",
        "aria-[current=true]:bg-muted",
        // Room for the menu button over the row.
        row.archived !== null && "pr-10 pointer-coarse:pr-14",
      )}
    >
      <span className="row-span-3 flex h-5 items-center self-start">
        {unread && (
          <>
            <span
              aria-hidden="true"
              className="pointer-events-none size-2 rounded-full bg-primary"
            />
            <span className="sr-only">{unreadLabel}</span>
          </>
        )}
      </span>
      <span
        className={cn(
          "truncate text-md",
          unread ? "font-semibold text-foreground" : "font-normal text-foreground/90",
        )}
      >
        {conversation.title}
      </span>
      <TextTooltip text={timestampLabel(activity)}>
        <time
          dateTime={activity}
          className={cn(
            "font-mono text-xs tabular-nums",
            unread ? "text-foreground" : "text-muted-foreground",
          )}
        >
          {elapsedLabel(activity, now)}
        </time>
      </TextTooltip>
      <span className="col-span-2 truncate text-sm text-muted-foreground">
        {row.preview === "" ? " " : row.preview}
      </span>
      <span className="col-span-2 flex min-w-0 items-center gap-2 text-xs text-faint">
        <span className="truncate">
          {scope} · {conversation.createdBy}
        </span>
        {state !== undefined && (
          <span className="ml-auto flex shrink-0 items-center gap-1.5 text-muted-foreground">
            <StateMark state={state.state} />
            {state.label}
          </span>
        )}
      </span>
    </button>
  );
  // A credential without a member has no archive.
  if (row.archived === null) return <li>{content}</li>;
  const archived = row.archived;
  const label = archived ? unarchiveLabel : archiveLabel;
  // The row leaves the list with its menu, so the menu returns focus to a row that stays, or to
  // the list's first control.
  const toggle = () => {
    const near = item.current?.nextElementSibling ?? item.current?.previousElementSibling;
    focusAfter.current =
      near?.querySelector<HTMLElement>("[data-inbox-row]") ??
      item.current?.closest("section") ??
      null;
    setArchived(!archived);
  };
  return (
    <ContextMenu>
      <ContextMenuTrigger render={<li ref={item} className="group/actions relative" />}>
        {content}
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                tone="muted"
                variant="ghost"
                size="icon-sm"
                visibility="contextual"
                className="absolute top-1/2 right-2 -translate-y-1/2 pointer-coarse:size-11"
              />
            }
            aria-label={conversationActionsLabel(conversation.title)}
          >
            <DotsThreeIcon weight="bold" aria-hidden="true" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-auto" finalFocus={focusAfter}>
            <DropdownMenuItem onClick={toggle}>{label}</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </ContextMenuTrigger>
      <ContextMenuContent finalFocus={focusAfter}>
        <ContextMenuItem onClick={toggle}>{label}</ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
};
