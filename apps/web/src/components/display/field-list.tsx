import type { Field } from "@usine/core/display";
import type { StreamName } from "@usine/core/plugin";
import { Option, type Schema } from "effect";
import { useId } from "react";
import { LabeledField } from "~/components/configuration/labeled-field";
import { expressionHelp, listHelp } from "~/lib/display/strings";
import { FieldInput } from "./field-input";

/** The values of a form's fields, by key. A secret's value is the new one that the person typed. */
export type FieldValues = Readonly<Record<string, Schema.Json>>;

/** Returns the help of `field`, then what its input kind needs said, such as a list's format. */
const fieldHelp = (field: Field, stream: StreamName | undefined): string | undefined => {
  const kind =
    field.input._tag === "List"
      ? listHelp
      : field.input._tag === "Expression"
        ? expressionHelp(stream)
        : undefined;
  const parts = [Option.getOrUndefined(field.help), kind].filter((part) => part !== undefined);
  return parts.length === 0 ? undefined : parts.join(" ");
};

/**
 * Returns the value of `field` in `values`, or its default while the person hasn't set it: a
 * cleared Number or Choice keeps its `null`. A secret has no default.
 */
const valueOf = (field: Field, values: FieldValues): Schema.Json => {
  if (Object.hasOwn(values, field.key)) return values[field.key] ?? null;
  return field.input._tag === "Secret" ? null : field.default;
};

type FieldListProps = {
  readonly fields: ReadonlyArray<Field>;
  /** The values that the person set; a field without a key here shows its default. */
  readonly values: FieldValues;
  readonly onChange: (key: string, value: Schema.Json) => void;
  /** The stream whose environment completes the form's expressions, such as a loop's trigger. */
  readonly stream?: StreamName | undefined;
  readonly disabled?: boolean;
};

/**
 * Draws a form from its fields alone, with one control per input kind: plugin settings, a
 * stream's settings, an effect's or a tool's arguments.
 */
export const FieldList = ({
  fields,
  values,
  onChange,
  stream,
  disabled = false,
}: FieldListProps) => {
  const prefix = useId();
  return (
    <div className="flex flex-col gap-4">
      {fields.map((field) => {
        const id = `${prefix}-${field.key}`;
        return (
          <LabeledField
            key={field.key}
            id={id}
            label={field.label}
            description={fieldHelp(field, stream)}
            errors={[]}
          >
            <FieldInput
              id={id}
              field={field}
              value={valueOf(field, values)}
              disabled={disabled}
              onChange={(value) => onChange(field.key, value)}
            />
          </LabeledField>
        );
      })}
    </div>
  );
};
