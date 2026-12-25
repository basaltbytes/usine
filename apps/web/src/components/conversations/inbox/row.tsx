import { sentence } from "@usine/api/computer/sentences";
import { DotsThreeIcon } from "@phosphor-icons/react";
import type { ConversationId } from "@usine/core/conversation";
import { DateTime } from "effect";
import { useRef } from "react";
import { archiveEntry, RowMenuEntries, selectByKey } from "~/components/conversations/inbox/menu";
import { StateMark } from "~/components/status-badge";
import { TextTooltip } from "~/components/text-tooltip";
import { Button } from "~/components/ui/button";
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from "~/components/ui/context-menu";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "~/components/ui/dropdown-menu";
import { useScopeName } from "~/hooks/use-conversation-access";
import { useCopyConversationLink } from "~/hooks/use-copy-conversation-link";
import type { ConversationRow } from "~/lib/conversations/queries";
import {
  conversationActionsLabel,
  failedLabel,
  queuedLabel,
  runningLabel,
  unreadLabel,
} from "~/lib/conversations/strings";
import { elapsedLabel, timestampLabel } from "~/lib/strings";
import { cn } from "~/lib/utils";

/** The last turn's state when the row shows it: only while it waits, runs, or has failed. */
const shownState = (row: ConversationRow) => {
  switch (row.lastTurn?.state._tag) {
    case "Queued":
      return { state: "Queued", label: queuedLabel };
    case "Waiting":
      return { state: "Queued", label: sentence("waiting", { computer: row.lastTurn.state.name }) };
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

/** One conversation of the inbox's list, with its menu and, for a member, its archive button. */
export const InboxRow = ({ row, selected, now, open, setArchived }: InboxRowProps) => {
  const { conversation } = row;
  const scope = useScopeName(conversation.scope);
  const item = useRef<HTMLLIElement>(null);
  const focusAfter = useRef<HTMLElement>(null);
  const copyLink = useCopyConversationLink();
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
        "transition-colors duration-100 group-hover/actions:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-inset active:bg-muted/70",
        // The row keeps its hover look under its open menu.
        "group-data-popup-open/actions:bg-muted/50 group-has-aria-expanded/actions:bg-muted/50",
        "aria-[current=true]:bg-muted",
        // Room for the buttons over the row where they always show.
        "pointer-coarse:pr-26 [@media(hover:none)]:pr-17 [@media(hover:none)]:pointer-coarse:pr-26",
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
      <span
        className={cn(
          "col-span-2 truncate text-sm text-muted-foreground",
          // Elsewhere the buttons cover only this line, while they show.
          "[@media(hover:hover)]:group-focus-within/actions:pr-14 [@media(hover:hover)]:group-hover/actions:pr-14",
          "[@media(hover:hover)]:group-data-popup-open/actions:pr-14 [@media(hover:hover)]:group-has-aria-expanded/actions:pr-14",
        )}
      >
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
  const { archived } = row;
  // The row leaves the list, so focus goes to a row that stays, or to the list's first control.
  const focusTarget = () => {
    const near = item.current?.nextElementSibling ?? item.current?.previousElementSibling;
    return (
      near?.querySelector<HTMLElement>("[data-inbox-row]") ??
      item.current?.closest("section")?.querySelector("button") ??
      null
    );
  };
  const entries = (
    <RowMenuEntries
      archived={archived}
      open={() => open(conversation.id)}
      copyLink={() => void copyLink(conversation.id)}
      toggleArchived={() => {
        // The menu moves focus when it closes.
        focusAfter.current = focusTarget();
        setArchived(archived !== true);
      }}
    />
  );
  const actionsLabel = conversationActionsLabel(conversation.title);
  const archive = archived === null ? undefined : archiveEntry(archived);
  return (
    <ContextMenu>
      <ContextMenuTrigger render={<li ref={item} className="group/actions relative" />}>
        {content}
        {/* Centred on the preview line, 2px under the row's middle. */}
        <div className="absolute top-[calc(50%+2px)] right-2 flex -translate-y-1/2 items-center gap-0.5">
          {archive !== undefined && (
            <TextTooltip text={archive.label} repeats>
              <Button
                tone="muted"
                variant="ghost"
                size="icon-sm"
                visibility="contextual"
                className="pointer-coarse:size-11"
                aria-label={archive.label}
                onClick={() => {
                  focusTarget()?.focus();
                  setArchived(archived !== true);
                }}
              >
                <archive.icon aria-hidden="true" />
              </Button>
            </TextTooltip>
          )}
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  tone="muted"
                  variant="ghost"
                  size="icon-sm"
                  visibility="contextual"
                  className="pointer-coarse:size-11"
                />
              }
              aria-label={actionsLabel}
            >
              <DotsThreeIcon weight="bold" aria-hidden="true" />
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              className="w-auto min-w-48"
              finalFocus={focusAfter}
              onKeyDown={selectByKey}
            >
              {entries}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent
        aria-label={actionsLabel}
        className="min-w-48"
        finalFocus={focusAfter}
        onKeyDown={selectByKey}
      >
        {entries}
      </ContextMenuContent>
    </ContextMenu>
  );
};
