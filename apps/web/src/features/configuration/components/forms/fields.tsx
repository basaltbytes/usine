import { type ReactNode, useId } from "react";
import { ChoiceSelect, type LabeledOption } from "~/components/configuration/choice-select";
import { LabeledField } from "~/components/configuration/labeled-field";
import { SuggestedInput, type Suggestion } from "~/components/configuration/suggested-input";
import { Input } from "~/components/ui/input";
import { NativeSelect } from "~/components/ui/native-select";
import { Textarea } from "~/components/ui/textarea";
import {
  fieldValue,
  stringValue,
  withField,
  type FormFieldsProps,
} from "~/features/configuration/lib/forms";
import { formCopy } from "~/features/configuration/strings";

export type FieldDefinition = {
  readonly path: string;
  readonly label: string;
  readonly description?: string;
  readonly kind?: "number" | "textarea";
  readonly options?: readonly string[];
  /** Choices with a label each; a choice's `leading` node, such as a mark, goes before its label. */
  readonly labeledOptions?: readonly LabeledOption[];
  /** The label of the choice that stands for no value; "Choose…" by default. */
  readonly unsetOption?: string;
  /** The choice that a missing value means, shown for it in place of `unsetOption`. Picking it removes the value. */
  readonly defaultOption?: string;
  /** Values to offer for a text field, which accepts any other. */
  readonly suggestions?: ReadonlyArray<Suggestion>;
  readonly readOnly?: boolean;
  readonly optional?: boolean;
};
type FormFieldProps = FormFieldsProps & FieldDefinition;
export const FormField = ({
  value,
  onChange,
  problems,
  path,
  label,
  description,
  kind,
  options,
  labeledOptions,
  unsetOption = formCopy.choose,
  defaultOption,
  suggestions,
  readOnly,
  optional,
}: FormFieldProps) => {
  const id = useId();
  const choices: readonly LabeledOption[] | undefined =
    labeledOptions ?? options?.map((value) => ({ value, label: value }));
  const errors = problems.filter((problem) => problem.path.join(".") === path);
  const change = (text: string) => {
    const next =
      (optional === true && text === "") || text === defaultOption
        ? undefined
        : kind === "number"
          ? text === ""
            ? undefined
            : Number(text)
          : text;
    onChange(withField(value, path, next));
  };
  const props = {
    id,
    value: stringValue(fieldValue(value, path) ?? defaultOption),
    readOnly,
    autoComplete: "off",
    spellCheck: false,
    "aria-invalid": errors.length > 0,
    "aria-describedby": `${id}-help`,
    onChange: (
      event: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>,
    ) => change(event.target.value),
  };
  return (
    <LabeledField
      id={id}
      label={label}
      description={description === "" ? undefined : description}
      errors={errors.map(({ message }) => message)}
    >
      {choices?.some(({ leading }) => leading !== undefined) === true ? (
        <ChoiceSelect
          id={id}
          value={props.value}
          choices={choices}
          disabled={readOnly}
          invalid={errors.length > 0}
          onChange={change}
        />
      ) : choices !== undefined ? (
        <NativeSelect {...props} className="w-full" disabled={readOnly}>
          {defaultOption === undefined && <option value="">{unsetOption}</option>}
          {choices.map(({ value, label }) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </NativeSelect>
      ) : kind === "textarea" ? (
        <Textarea {...props} className="min-h-36 min-w-0 [field-sizing:fixed]" />
      ) : suggestions !== undefined ? (
        <SuggestedInput {...props} suggestions={suggestions} />
      ) : (
        <Input {...props} type={kind === "number" ? "number" : "text"} step="any" />
      )}
    </LabeledField>
  );
};

type FieldsProps = FormFieldsProps & {
  readonly definitions: readonly FieldDefinition[];
  /** Fields with a control of their own, after those of `definitions`. */
  readonly children?: ReactNode;
};
export const Fields = ({ definitions, children, ...fields }: FieldsProps) => (
  <div className="grid min-w-0 gap-x-8 gap-y-5 sm:grid-cols-2">
    {definitions.map((definition) => (
      <FormField key={definition.path} {...fields} {...definition} />
    ))}
    {children}
  </div>
);
