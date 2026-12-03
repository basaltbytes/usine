import type { ReactNode, Ref } from "react";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { chooseLabel } from "~/lib/configuration/strings";

export type LabeledOption = {
  readonly value: string;
  readonly label: string;
  readonly leading?: ReactNode;
};

type ChoiceProps = { readonly choice: LabeledOption };

/** Renders a choice's leading node, if any, then its label. */
const Choice = ({ choice }: ChoiceProps) => (
  <span className="flex min-w-0 items-center gap-2">
    {choice.leading}
    <span className="truncate">{choice.label}</span>
  </span>
);

type ChoiceSelectProps = {
  readonly id: string;
  readonly value: string;
  readonly choices: readonly LabeledOption[];
  readonly disabled: boolean | undefined;
  readonly invalid: boolean;
  /** Receives the chosen value, or "" for no choice. */
  readonly onChange: (value: string) => void;
  /** Receives the trigger, which takes the field's focus. */
  readonly triggerRef?: Ref<HTMLButtonElement> | undefined;
};

/** A choice field whose choices show a leading node, which an `<option>` can't contain. */
export const ChoiceSelect = ({
  id,
  value,
  choices,
  disabled,
  invalid,
  onChange,
  triggerRef,
}: ChoiceSelectProps) => (
  <Select<string>
    value={value === "" ? null : value}
    onValueChange={(next) => onChange(next ?? "")}
    disabled={disabled}
    items={[
      { value: null, label: chooseLabel },
      ...choices.map((choice) => ({ value: choice.value, label: <Choice choice={choice} /> })),
    ]}
  >
    <SelectTrigger
      ref={triggerRef}
      id={id}
      className="w-full"
      aria-invalid={invalid}
      aria-describedby={`${id}-help`}
    >
      <SelectValue />
    </SelectTrigger>
    <SelectContent>
      <SelectItem value={null}>{chooseLabel}</SelectItem>
      {choices.map((choice) => (
        <SelectItem key={choice.value} value={choice.value} label={choice.label}>
          <Choice choice={choice} />
        </SelectItem>
      ))}
    </SelectContent>
  </Select>
);
