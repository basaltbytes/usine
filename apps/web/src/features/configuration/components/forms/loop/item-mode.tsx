import { useId } from "react";
import { DEFAULT_ITEM_MODE, ITEM_MODES } from "@usine/core/loop";
import type { Schema } from "effect";
import { LabeledField } from "~/components/configuration/labeled-field";
import { NativeSelect } from "~/components/ui/native-select";
import { loopFormCopy as copy } from "~/features/configuration/strings";

type ItemModeFieldProps = {
  readonly value: Schema.Json | undefined;
  readonly errors: ReadonlyArray<string>;
  readonly readOnly: boolean;
  readonly onChange: (value: string) => void;
};

export const ItemModeField = ({ value, errors, readOnly, onChange }: ItemModeFieldProps) => {
  const id = useId();
  const mode = value === "shared" ? value : DEFAULT_ITEM_MODE;
  return (
    <LabeledField id={id} label={copy.item} errors={errors} description={copy.itemHint}>
      {readOnly ? (
        <p id={id}>{copy.itemModes[mode]}</p>
      ) : (
        <NativeSelect
          id={id}
          value={mode}
          aria-describedby={`${id}-help`}
          aria-invalid={errors.length > 0}
          className="w-full [&_select]:w-full"
          onChange={(event) => onChange(event.target.value)}
        >
          {ITEM_MODES.map((item) => (
            <option key={item} value={item}>
              {copy.itemModes[item]}
            </option>
          ))}
        </NativeSelect>
      )}
    </LabeledField>
  );
};
