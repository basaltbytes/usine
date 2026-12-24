import {
  ArchiveIcon,
  BoxArrowUpIcon,
  ChatsCircleIcon,
  type Icon,
  LinkSimpleIcon,
} from "@phosphor-icons/react";
import type { KeyboardEvent } from "react";
import {
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
} from "~/components/ui/dropdown-menu";
import {
  archiveLabel,
  copyLinkLabel,
  openLabel,
  unarchiveLabel,
} from "~/lib/conversations/strings";

type Entry = {
  readonly label: string;
  readonly icon: Icon;
  /** The letter that selects the entry while the menu is open, in uppercase. */
  readonly accessKey: string;
};

const openEntry: Entry = { label: openLabel, icon: ChatsCircleIcon, accessKey: "O" };
const copyLinkEntry: Entry = { label: copyLinkLabel, icon: LinkSimpleIcon, accessKey: "C" };

/** Returns the entry that archives a conversation, or ends the archive of an archived one. */
export const archiveEntry = (archived: boolean): Entry =>
  archived
    ? { label: unarchiveLabel, icon: BoxArrowUpIcon, accessKey: "U" }
    : { label: archiveLabel, icon: ArchiveIcon, accessKey: "A" };

type EntryItemProps = { readonly entry: Entry; readonly select: () => void };

const EntryItem = ({ entry, select }: EntryItemProps) => (
  <DropdownMenuItem aria-keyshortcuts={entry.accessKey} onClick={select}>
    <entry.icon aria-hidden="true" />
    {entry.label}
    <DropdownMenuShortcut aria-hidden="true">{entry.accessKey}</DropdownMenuShortcut>
  </DropdownMenuItem>
);

type RowMenuEntriesProps = {
  /** Whether the conversation is archived, or `null` for a credential without an archive. */
  readonly archived: boolean | null;
  readonly open: () => void;
  readonly copyLink: () => void;
  readonly toggleArchived: () => void;
};

/**
 * The entries of a row's menu, for the popup of either `DropdownMenu` or `ContextMenu`: both render
 * the same Base UI menu. The popup selects an entry by its letter with `selectByKey`.
 */
export const RowMenuEntries = ({
  archived,
  open,
  copyLink,
  toggleArchived,
}: RowMenuEntriesProps) => (
  <>
    <EntryItem entry={openEntry} select={open} />
    <EntryItem entry={copyLinkEntry} select={copyLink} />
    {archived !== null && (
      <>
        <DropdownMenuSeparator />
        <EntryItem entry={archiveEntry(archived)} select={toggleArchived} />
      </>
    )}
  </>
);

/** Selects the entry whose letter is pressed. The menu's typeahead would only highlight it. */
export const selectByKey = (
  event: KeyboardEvent<HTMLDivElement> & { readonly preventBaseUIHandler: () => void },
) => {
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  const pressed = event.key.toUpperCase();
  const item = [...event.currentTarget.querySelectorAll<HTMLElement>("[aria-keyshortcuts]")].find(
    (candidate) => candidate.getAttribute("aria-keyshortcuts") === pressed,
  );
  if (item === undefined) return;
  event.preventDefault();
  event.stopPropagation();
  event.preventBaseUIHandler();
  item.click();
};
