import { useState, type RefObject } from "react";
import type { Stream } from "@usine/core/trigger";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "~/components/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "~/components/ui/popover";
import { loopFormCopy } from "~/features/configuration/strings";
import { useStreams } from "~/lib/configuration/capabilities";
import { payloadGroups } from "./completion";

const copy = loopFormCopy.fields;

type FieldListProps = {
  readonly stream: Stream;
  readonly prefix: string;
  readonly onChoose: (field: string) => void;
};

const FieldList = ({ stream, prefix, onChoose }: FieldListProps) => {
  const [search, setSearch] = useState(prefix);
  const environment = useStreams().stream(stream)?.environment;
  return (
    <Command variant="embedded">
      <CommandInput
        value={search}
        onValueChange={setSearch}
        placeholder={copy.search}
        aria-label={copy.search}
        variant="code"
      />
      <CommandList className="max-h-64">
        <CommandEmpty variant="compact">{copy.none}</CommandEmpty>
        {(environment === undefined ? [] : payloadGroups(environment)).map(
          ({ heading, fields }) => (
            <CommandGroup key={heading} heading={heading}>
              {fields.map((field) => (
                <CommandItem key={field} value={field} size="code" onSelect={() => onChoose(field)}>
                  {field}
                </CommandItem>
              ))}
            </CommandGroup>
          ),
        )}
      </CommandList>
    </Command>
  );
};

type PayloadFieldsHintProps = {
  readonly id?: string;
  readonly stream: Stream;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /** The path before the cursor; the list opens filtered by it. */
  readonly prefix: string;
  readonly onChoose: (field: string) => void;
  /** The editor, which has the focus again after the list closes. */
  readonly editor: RefObject<HTMLElement | null>;
  /** Text before the sentence, such as the format of the field. */
  readonly lead?: string | undefined;
};

/**
 * The hint under a field that takes payload fields. The word "field" opens the fields of the
 * stream, searchable and grouped by object, and a choice is inserted at the cursor.
 */
export const PayloadFieldsHint = ({
  id,
  stream,
  open,
  onOpenChange,
  prefix,
  onChoose,
  editor,
  lead,
}: PayloadFieldsHintProps) => (
  <p id={id} className="text-xs text-muted-foreground">
    {lead !== undefined && `${lead} `}
    {copy.before}{" "}
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger
        render={
          <button
            type="button"
            className="cursor-pointer rounded-sm text-primary outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-inset"
          />
        }
      >
        {copy.field}
      </PopoverTrigger>
      <PopoverContent variant="flush" align="start" className="w-80" finalFocus={editor}>
        <FieldList stream={stream} prefix={prefix} onChoose={onChoose} />
      </PopoverContent>
    </Popover>{" "}
    {copy.after}
  </p>
);
