import { useState } from "react";
import { Input } from "~/components/ui/input";

type NumberFieldProps = {
  readonly id: string;
  /** The stored whole number. */
  readonly value: number;
  readonly min: number;
  readonly max?: number;
  /** Called with each whole number from `min` to `max` that the member types. */
  readonly onChange: (value: number) => void;
};

/**
 * A whole number of the loop drawer. The field keeps what the member types, so that it can be
 * cleared and typed again; text that isn't a number in range changes nothing, and the stored
 * number shows again when the field loses the focus.
 */
export const NumberField = ({ id, value, min, max, onChange }: NumberFieldProps) => {
  // The text as typed, with the stored number it was typed over.
  const [typed, setTyped] = useState<{ readonly text: string; readonly over: number } | null>(null);
  const text = typed !== null && typed.over === value ? typed.text : String(value);
  return (
    <Input
      id={id}
      type="number"
      min={min}
      max={max}
      inputMode="numeric"
      variant="number"
      className="w-28"
      value={text}
      onChange={(event) => {
        const next = event.target.value;
        const number = Number(next);
        const valid = /^\d+$/u.test(next) && number >= min && (max === undefined || number <= max);
        setTyped({ text: next, over: valid ? number : value });
        if (valid && number !== value) onChange(number);
      }}
      onBlur={() => setTyped(null)}
    />
  );
};
