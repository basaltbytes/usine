import type { Field } from "@usine/core/display";
import { Schema } from "effect";
import { Input } from "~/components/ui/input";
import { NativeSelect, NativeSelectOption } from "~/components/ui/native-select";
import { Switch } from "~/components/ui/switch";
import { Textarea } from "~/components/ui/textarea";
import { chooseLabel } from "~/lib/configuration/strings";
import { secretSetPlaceholder, secretUnsetPlaceholder } from "~/lib/display/strings";

const isString = Schema.is(Schema.String);
const isNumber = Schema.is(Schema.Finite);
const isLines = Schema.is(Schema.Array(Schema.String));

const text = (value: Schema.Json): string => (isString(value) ? value : "");

const lines = (value: Schema.Json): string => (isLines(value) ? value.join("\n") : "");

type FieldInputProps = {
  readonly id: string;
  readonly field: Field;
  /** The field's value; for a secret, the new value that the person typed, if any. */
  readonly value: Schema.Json;
  readonly disabled: boolean;
  readonly onChange: (value: Schema.Json) => void;
};

/** The control of one field, picked by its input kind alone. */
export const FieldInput = ({ id, field, value, disabled, onChange }: FieldInputProps) => {
  const common = {
    id,
    disabled,
    required: field.required,
    "aria-describedby": `${id}-help`,
  };
  switch (field.input._tag) {
    case "Text":
      return (
        <Input {...common} value={text(value)} onChange={(event) => onChange(event.target.value)} />
      );
    case "Secret":
      return (
        <Input
          {...common}
          type="password"
          autoComplete="off"
          // The server never sends a secret, so the field starts empty and says whether one is set.
          required={field.required && !field.input.set}
          placeholder={field.input.set ? secretSetPlaceholder : secretUnsetPlaceholder}
          value={text(value)}
          onChange={(event) => onChange(event.target.value)}
        />
      );
    case "Number":
      return (
        <Input
          {...common}
          type="number"
          variant="number"
          value={isNumber(value) ? String(value) : ""}
          onChange={(event) =>
            onChange(event.target.value === "" ? null : event.target.valueAsNumber)
          }
        />
      );
    case "Toggle":
      return (
        <Switch
          id={id}
          disabled={disabled}
          aria-describedby={`${id}-help`}
          checked={value === true}
          onCheckedChange={(checked) => onChange(checked)}
        />
      );
    case "Choice":
      return (
        <NativeSelect
          {...common}
          variant="form"
          className="w-full"
          value={text(value)}
          onChange={(event) => onChange(event.target.value === "" ? null : event.target.value)}
        >
          <NativeSelectOption value="">{chooseLabel}</NativeSelectOption>
          {field.input.options.map((option) => (
            <NativeSelectOption key={option.value} value={option.value}>
              {option.label}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      );
    case "List":
      return (
        <Textarea
          {...common}
          value={lines(value)}
          onChange={(event) => onChange(event.target.value.split("\n"))}
        />
      );
    case "Expression":
      return (
        <Textarea
          {...common}
          variant="code"
          spellCheck={false}
          value={text(value)}
          onChange={(event) => onChange(event.target.value)}
        />
      );
  }
};
