import {
  type BrainDraft,
  effortChoices,
  effortLabel,
  type ModelOptionChoice,
} from "@usine/core/agent/model-catalog";
import { useState } from "react";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import {
  Combobox,
  ComboboxContent,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxTrigger,
} from "~/components/ui/combobox";
import { useModelCatalog } from "~/lib/configuration/model-catalog";
import { effortSelectCopy } from "~/lib/configuration/strings";
import { cn } from "~/lib/utils";

/** Whether `choice` answers to `text`, by its label or its value. */
const matches = ({ id, label }: ModelOptionChoice, text: string) =>
  [id, label].some((name) => name.toLowerCase().includes(text.toLowerCase()));

type EffortChoiceProps = { readonly choice: ModelOptionChoice };

const EffortChoice = ({ choice }: EffortChoiceProps) => (
  <span className="flex min-w-0 flex-col pr-5">
    <span className="flex items-center gap-1.5">
      {choice.label}
      {choice.default === true && <Badge variant="secondary">{effortSelectCopy.default}</Badge>}
    </span>
    {choice.description !== undefined && (
      <span className="text-muted-foreground">{choice.description}</span>
    )}
  </span>
);

type EffortSelectProps = {
  /** The brain whose effort to choose: its model gives the choices. */
  readonly brain: BrainDraft;
  readonly onChange: (effort: string) => void;
  readonly disabled?: boolean | undefined;
  /** `compact` is a control of a toolbar, and `field`, the default, fills its form field. */
  readonly size?: "field" | "compact";
  readonly id?: string;
  readonly "aria-label"?: string;
  readonly "aria-describedby"?: string;
  readonly "aria-invalid"?: boolean;
};

/**
 * Chooses an effort among those that the catalog lists for the model, or any other text. An effort
 * that the catalog doesn't list shows as it is.
 */
export const EffortSelect = ({
  brain,
  onChange,
  disabled = false,
  size = "field",
  ...trigger
}: EffortSelectProps) => {
  const choices = effortChoices(useModelCatalog(), brain);
  const [query, setQuery] = useState("");
  const typed = query.trim();
  const found = choices.filter((choice) => matches(choice, typed)).map(({ id }) => id);
  const listed = choices.some(({ id }) => id === typed);
  return (
    <Combobox<string>
      items={choices.map(({ id }) => id)}
      filteredItems={typed === "" || listed ? found : [...found, typed]}
      autoHighlight
      value={brain.effort === "" ? null : brain.effort}
      itemToStringLabel={(effort) => effortLabel(choices, effort)}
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
        render={
          <Button
            variant="outline"
            size={size === "field" ? "disclosure" : "sm"}
            className={cn(
              "min-w-0 justify-between",
              size === "field" ? "w-full" : "max-w-44 max-sm:h-11 pointer-coarse:h-11",
            )}
          />
        }
      >
        <span className="truncate">{effortLabel(choices, brain.effort)}</span>
      </ComboboxTrigger>
      <ComboboxContent align={size === "field" ? "start" : "end"} className="min-w-64">
        <ComboboxInput
          showTrigger={false}
          aria-label={effortSelectCopy.search}
          placeholder={effortSelectCopy.search}
        />
        <ComboboxList>
          {(effort: string) => {
            const choice = choices.find(({ id }) => id === effort);
            return (
              <ComboboxItem key={effort} value={effort}>
                {choice === undefined ? (
                  effortSelectCopy.use(effort)
                ) : (
                  <EffortChoice choice={choice} />
                )}
              </ComboboxItem>
            );
          }}
        </ComboboxList>
      </ComboboxContent>
    </Combobox>
  );
};
