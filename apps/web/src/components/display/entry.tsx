import { CheckCircleIcon, XCircleIcon } from "@phosphor-icons/react";
import type { Entry } from "@usine/core/display";
import { Option } from "effect";
import { Item, ItemActions, ItemContent, ItemDescription, ItemTitle } from "~/components/ui/item";
import { entryStateLabel } from "~/lib/display/strings";
import { cn } from "~/lib/utils";
import { OpenButton } from "./action-button";

const stateIcons = {
  done: { Icon: CheckCircleIcon, color: "text-run-succeeded" },
  failed: { Icon: XCircleIcon, color: "text-destructive" },
} as const;

type EntryLineProps = {
  readonly entry: Entry;
};

/**
 * Draws one line of what happened from its block alone: the icon and word of its state, its label
 * and summary as plain text, and the button that opens its link.
 */
export const EntryLine = ({ entry }: EntryLineProps) => {
  const { Icon, color } = stateIcons[entry.state];
  const summary = Option.getOrUndefined(entry.summary);
  const link = Option.getOrUndefined(entry.link);
  return (
    <Item variant="row" role="listitem" data-state={entry.state}>
      <Icon aria-hidden="true" weight="fill" className={cn("size-3.5 shrink-0", color)} />
      <ItemContent className="min-w-0">
        <ItemTitle>
          <span className="sr-only">{entryStateLabel[entry.state]}: </span>
          {entry.label}
        </ItemTitle>
        {summary !== undefined && <ItemDescription>{summary}</ItemDescription>}
      </ItemContent>
      {link !== undefined && (
        <ItemActions>
          <OpenButton action={link} variant="ghost" />
        </ItemActions>
      )}
    </Item>
  );
};
