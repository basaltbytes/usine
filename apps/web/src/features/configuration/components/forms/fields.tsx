import { type ReactNode, useId } from "react";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { NativeSelect } from "~/components/ui/native-select";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Textarea } from "~/components/ui/textarea";
import {
  fieldValue,
  stringValue,
  withField,
  type FormFieldsProps,
} from "~/features/configuration/lib/forms";
import { formCopy } from "~/features/configuration/strings";

export type LabeledOption = {
  readonly value: string;
  readonly label: string;
  readonly leading?: ReactNode;
};

export type FieldDefinition = {
  readonly path: string;
  readonly label: string;
  readonly description?: string;
  readonly kind?: "number" | "textarea";
  readonly options?: readonly string[];
  /** Choices with a label each; a choice's `leading` node, such as a mark, goes before its label. */
  readonly labeledOptions?: readonly LabeledOption[];
  readonly suggestions?: readonly string[];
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
      optional === true && text === ""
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
    value: stringValue(fieldValue(value, path)),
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
    <div className="flex min-w-0 flex-col gap-2">
      <Label htmlFor={id}>{label}</Label>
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
          <option value="">{formCopy.choose}</option>
          {choices.map(({ value, label }) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </NativeSelect>
      ) : kind === "textarea" ? (
        <Textarea {...props} className="min-h-36 min-w-0 [field-sizing:fixed]" />
      ) : (
        <Input
          {...props}
          type={kind === "number" ? "number" : "text"}
          step="any"
          list={suggestions === undefined ? undefined : `${id}-options`}
        />
      )}
      {suggestions !== undefined && (
        <datalist id={`${id}-options`}>
          {suggestions.map((suggestion) => (
            <option key={suggestion} value={suggestion} />
          ))}
        </datalist>
      )}
      <div id={`${id}-help`} className="space-y-1 text-xs wrap-anywhere">
        {description && <p className="text-muted-foreground">{description}</p>}
        {errors.map((error, index) => (
          <p role="alert" key={index} className="text-destructive">
            {error.message}
          </p>
        ))}
      </div>
    </div>
  );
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
};

/** A choice field whose choices show a leading node, which an `<option>` can't contain. */
const ChoiceSelect = ({ id, value, choices, disabled, invalid, onChange }: ChoiceSelectProps) => (
  <Select<string>
    value={value === "" ? null : value}
    onValueChange={(next) => onChange(next ?? "")}
    disabled={disabled}
    items={[
      { value: null, label: formCopy.choose },
      ...choices.map((choice) => ({ value: choice.value, label: <Choice choice={choice} /> })),
    ]}
  >
    <SelectTrigger
      id={id}
      className="w-full"
      aria-invalid={invalid}
      aria-describedby={`${id}-help`}
    >
      <SelectValue />
    </SelectTrigger>
    <SelectContent>
      <SelectItem value={null}>{formCopy.choose}</SelectItem>
      {choices.map((choice) => (
        <SelectItem key={choice.value} value={choice.value} label={choice.label}>
          <Choice choice={choice} />
        </SelectItem>
      ))}
    </SelectContent>
  </Select>
);

type FieldsProps = FormFieldsProps & { readonly definitions: readonly FieldDefinition[] };
export const Fields = ({ definitions, ...fields }: FieldsProps) => (
  <div className="grid min-w-0 gap-x-8 gap-y-5 sm:grid-cols-2">
    {definitions.map((definition) => (
      <FormField key={definition.path} {...fields} {...definition} />
    ))}
  </div>
);
