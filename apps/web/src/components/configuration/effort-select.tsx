import { Effort } from "@usine/core/agent/brain";
import { type BrainDraft, defaultLabel, effortChoices } from "@usine/core/agent/model-catalog";
import { Option, Schema } from "effect";
import { UNSET, ValueSelect, type ValueSelectProps } from "~/components/configuration/value-select";
import { useModelCatalog } from "~/lib/configuration/model-catalog";
import { effortSelectCopy } from "~/lib/configuration/strings";

const decodeEffort = Schema.decodeOption(Effort);

type EffortSelectProps = Omit<
  ValueSelectProps,
  "unset" | "choices" | "value" | "onChange" | "search" | "refusal"
> & {
  /** The brain whose effort to choose: its model gives the choices. */
  readonly brain: BrainDraft;
  /** Receives the effort, or `undefined` for the default of the harness. */
  readonly onChange: (effort: Effort | undefined) => void;
};

/**
 * Chooses the default effort, which sets none, one of those that the catalog lists for the model, or
 * any other text that an effort can be.
 */
export const EffortSelect = ({ brain, onChange, ...select }: EffortSelectProps) => {
  const choices = effortChoices(useModelCatalog(), brain);
  return (
    <ValueSelect
      {...select}
      unset={defaultLabel(choices)}
      choices={choices}
      value={brain.effort ?? UNSET}
      search={effortSelectCopy.search}
      refusal={(typed) =>
        Option.isNone(decodeEffort(typed)) ? effortSelectCopy.tooLong : undefined
      }
      onChange={(next) => {
        if (next === UNSET) onChange(undefined);
        else Option.map(decodeEffort(next), onChange);
      }}
    />
  );
};
