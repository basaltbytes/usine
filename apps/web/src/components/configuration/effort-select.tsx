import { Effort } from "@usine/core/agent/brain";
import { type BrainDraft, effortChoices } from "@usine/core/agent/model-catalog";
import { Option, Schema } from "effect";
import { ValueSelect, type ValueSelectProps } from "~/components/configuration/value-select";
import { useModelCatalog } from "~/lib/configuration/model-catalog";
import { effortSelectCopy } from "~/lib/configuration/strings";

const decodeEffort = Schema.decodeOption(Effort);

type EffortSelectProps = Omit<
  ValueSelectProps,
  "choices" | "value" | "onChange" | "search" | "refusal"
> & {
  /** The brain whose effort to choose: its model gives the choices. */
  readonly brain: BrainDraft;
  readonly onChange: (effort: Effort) => void;
};

/**
 * Chooses an effort among those that the catalog lists for the model, or any other text that an
 * effort can be.
 */
export const EffortSelect = ({ brain, onChange, ...select }: EffortSelectProps) => (
  <ValueSelect
    {...select}
    choices={effortChoices(useModelCatalog(), brain)}
    value={brain.effort}
    search={effortSelectCopy.search}
    refusal={(typed) => (Option.isNone(decodeEffort(typed)) ? effortSelectCopy.tooLong : undefined)}
    onChange={(next) => Option.map(decodeEffort(next), onChange)}
  />
);
