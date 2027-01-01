import { TextTooltip } from "~/components/text-tooltip";
import { useQuery } from "@tanstack/react-query";
import { searchQuery } from "~/lib/overview";
import { defaultFilter } from "cmdk";
import { MagnifyingGlassIcon } from "@phosphor-icons/react";
import type { NavigationView } from "@usine/api/overview";
import { useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Button } from "~/components/ui/button";
import {
  Command,
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "~/components/ui/command";
import { PageCommandsContext } from "./context";
import { NavigationCommands } from "./navigation";
import { paletteCopy } from "./strings";

type CommandPaletteProps = { readonly overview: NavigationView };

export const CommandPalette = ({ overview }: CommandPaletteProps) => {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const { data: searchable } = useQuery({
    ...searchQuery(),
    enabled: open && search.trim().length > 0,
  });
  const commands = useContext(PageCommandsContext);
  const currentCommands = useRef(commands);
  // oxlint-disable-next-line usine/no-unreasoned-effect -- Keep delayed dialog-close actions synchronized with the committed command registry.
  useLayoutEffect(() => {
    currentCommands.current = commands;
  }, [commands]);
  const selected = useRef<(() => void) | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const show = () => {
    returnFocus.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : trigger.current;
    setSearch("");
    setOpen(true);
  };
  // oxlint-disable-next-line usine/no-unreasoned-effect -- Listen for the document keyboard shortcuts.
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.repeat) return;
      const command = open
        ? undefined
        : currentCommands.current.find(({ key }) => key === event.key);
      if (command !== undefined) {
        event.preventDefault();
        command.run();
        return;
      }
      if (event.key.toLowerCase() !== "k") return;
      event.preventDefault();
      if (open) setOpen(false);
      else show();
    };
    document.addEventListener("keydown", keydown);
    return () => document.removeEventListener("keydown", keydown);
  }, [open]);
  const select = (run: () => void) => {
    selected.current = run;
    setOpen(false);
  };
  return (
    <>
      <TextTooltip text="Commands (⌘K / Ctrl+K)">
        <Button
          ref={trigger}
          variant="ghost"
          size="icon"
          aria-label={paletteCopy.open}
          aria-keyshortcuts="Meta+K Control+K"
          onClick={show}
        >
          <MagnifyingGlassIcon aria-hidden="true" />
        </Button>
      </TextTooltip>
      <CommandDialog
        title={paletteCopy.title}
        description={paletteCopy.description}
        open={open}
        onOpenChange={setOpen}
        onOpenChangeComplete={(opened) => {
          if (opened) return;
          const action = selected.current;
          selected.current = null;
          if (returnFocus.current?.isConnected === true) returnFocus.current.focus();
          action?.();
        }}
      >
        <Command
          filter={(value, search) =>
            /^#?\d+$/u.test(search.trim())
              ? Number(value.split(" ").includes(`#${search.trim().replace(/^#/u, "")}`))
              : defaultFilter(value, search)
          }
        >
          <CommandInput
            autoFocus
            aria-label={paletteCopy.search}
            placeholder={paletteCopy.search}
            value={search}
            onValueChange={setSearch}
          />
          <CommandList className="max-h-[min(18rem,50dvh)]">
            <CommandEmpty>{paletteCopy.empty}</CommandEmpty>
            <NavigationCommands
              overview={searchable ?? overview}
              select={select}
              searching={search.trim().length > 0}
            />
            {commands.length > 0 && (
              <CommandGroup heading={paletteCopy.actions}>
                {commands.map(({ id, label }) => (
                  <CommandItem
                    key={id}
                    value={`action ${label}`}
                    onSelect={() =>
                      select(() =>
                        currentCommands.current.find((command) => command.id === id)?.run(),
                      )
                    }
                  >
                    {label}
                  </CommandItem>
                ))}
              </CommandGroup>
            )}
          </CommandList>
        </Command>
      </CommandDialog>
    </>
  );
};
