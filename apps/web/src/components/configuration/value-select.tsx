import { PlusIcon } from "@phosphor-icons/react";
import type { ModelOptionChoice } from "@usine/core/agent/model-catalog";
import { type ReactNode, useId, useState } from "react";
import { Button } from "~/components/ui/button";
import {
  Combobox,
  ComboboxContent,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxTrigger,
} from "~/components/ui/combobox";
import { chooseLabel, valueSelectCopy } from "~/lib/configuration/strings";
import { cn } from "~/lib/utils";

export type SelectChoice = ModelOptionChoice & {
  /** Goes before the label, such as a mark. */
  readonly leading?: ReactNode;
};

/** The value of a control that has no value. */
export const UNSET = "";

/**
 * Whether `choice` answers to `text`, by its label or its value. The choice of no value answers only
 * to the start of its label, so that `low` finds `Low` and not `Default (Low)`.
 */
const matches = ({ id, label }: ModelOptionChoice, text: string) =>
  id === UNSET
    ? label.toLowerCase().startsWith(text.toLowerCase())
    : [id, label].some((name) => name.toLowerCase().includes(text.toLowerCase()));

/** Whether `text` is the whole label or value of `choice`, which then comes first. */
const matchesExactly = ({ id, label }: ModelOptionChoice, text: string) =>
  [id, label].some((name) => name.toLowerCase() === text.toLowerCase());

type ValueChoiceProps = { readonly choice: SelectChoice };

const ValueChoice = ({ choice }: ValueChoiceProps) => (
  <span className="flex min-w-0 flex-col pr-5">
    <span className="flex items-center gap-1.5">
      {choice.leading}
      <span className="min-w-0 truncate">{choice.label}</span>
    </span>
    {choice.description !== undefined && (
      <span className="text-muted-foreground">{choice.description}</span>
    )}
  </span>
);

export type ValueSelectProps = {
  /** The label of the first choice, which is no value, for a control that can have none. */
  readonly unset?: string;
  readonly choices: ReadonlyArray<SelectChoice>;
  readonly value: string;
  readonly onChange: (value: string) => void;
  /** The name and the placeholder of the box that takes the typed text. */
  readonly search: string;
  /** Returns why the typed text can't be a value, or `undefined` when it can. */
  readonly refusal?: (typed: string) => string | undefined;
  readonly disabled?: boolean | undefined;
  /**
   * `compact` is a control of a toolbar, `field`, the default, fills its form field, and `add` is a
   * button that adds the chosen value to a list.
   */
  readonly size?: "field" | "compact" | "add";
  readonly id?: string;
  readonly "aria-label"?: string;
  readonly "aria-describedby"?: string;
  readonly "aria-invalid"?: boolean;
};

/** Chooses one of `choices`, or any other text. A value that `choices` don't list shows as it is. */
export const ValueSelect = ({
  unset,
  choices: values,
  value,
  onChange,
  search,
  refusal,
  disabled = false,
  size = "field",
  ...trigger
}: ValueSelectProps) => {
  const choices: ReadonlyArray<SelectChoice> =
    unset === undefined ? values : [{ id: UNSET, label: unset }, ...values];
  const empty = value === UNSET && unset === undefined;
  const [query, setQuery] = useState("");
  const refusalId = useId();
  const typed = query.trim();
  const exact = (choice: SelectChoice) => matchesExactly(choice, typed);
  const matching = choices.filter((choice) => matches(choice, typed));
  const found = [...matching.filter(exact), ...matching.filter((choice) => !exact(choice))].map(
    ({ id }) => id,
  );
  const listed = choices.some(({ id }) => id === typed);
  const refused = typed === "" || listed ? undefined : refusal?.(typed);
  const labelOf = (id: string) => choices.find((choice) => choice.id === id)?.label ?? id;
  return (
    <Combobox<string>
      items={choices.map(({ id }) => id)}
      filteredItems={typed === "" || listed || refused !== undefined ? found : [...found, typed]}
      autoHighlight
      value={empty ? null : value}
      itemToStringLabel={labelOf}
      disabled={disabled}
      inputValue={query}
      onInputValueChange={setQuery}
      onOpenChange={() => setQuery("")}
      onValueChange={(next) => {
        if (next !== null) onChange(next);
      }}
    >
      <ComboboxTrigger
        {...trigger}
        caret={size !== "add"}
        render={
          <Button
            variant={size === "add" ? "ghost" : "outline"}
            size={size === "field" ? "disclosure" : "sm"}
            className={cn(
              "min-w-0 justify-between",
              size === "field" && "w-full",
              size === "compact" && "max-w-44",
              size !== "field" && "max-sm:h-11 pointer-coarse:h-11",
            )}
          />
        }
      >
        {size === "add" ? (
          <>
            <PlusIcon />
            {trigger["aria-label"]}
          </>
        ) : empty ? (
          <span className="truncate text-muted-foreground">{chooseLabel}</span>
        ) : (
          <span className="truncate">{labelOf(value)}</span>
        )}
      </ComboboxTrigger>
      <ComboboxContent align={size === "compact" ? "end" : "start"} className="min-w-64">
        <ComboboxInput
          showTrigger={false}
          aria-label={search}
          placeholder={search}
          aria-invalid={refused !== undefined}
          aria-describedby={refused === undefined ? undefined : refusalId}
        />
        {refused !== undefined && (
          <p id={refusalId} role="alert" className="px-3 py-2 text-xs text-destructive">
            {refused}
          </p>
        )}
        <ComboboxList>
          {(id: string) => {
            const choice = choices.find((choice) => choice.id === id);
            return (
              <ComboboxItem key={id} value={id}>
                {choice === undefined ? (
                  <span className="min-w-0 pr-5 wrap-anywhere">{valueSelectCopy.use(id)}</span>
                ) : (
                  <ValueChoice choice={choice} />
                )}
              </ComboboxItem>
            );
          }}
        </ComboboxList>
      </ComboboxContent>
    </Combobox>
  );
};
