import { useId, type ReactNode } from "react";
import {
  Field as FormField,
  FieldDescription,
  FieldError,
  FieldLabel,
} from "~/components/ui/field";

type FieldProps = {
  readonly label: string;
  readonly hint?: string | undefined;
  readonly problem?: string | null;
  readonly children: (props: { id: string; describedBy: string | undefined }) => ReactNode;
};

/** A field of the label form: its label, the control, and a hint or a problem under it. */
export const Field = ({ label, hint, problem = null, children }: FieldProps) => {
  const id = useId();
  const hintId = useId();
  const problemId = useId();
  const described = [
    ...(hint !== undefined && problem === null ? [hintId] : []),
    ...(problem === null ? [] : [problemId]),
  ];
  const describedBy = described.length === 0 ? undefined : described.join(" ");
  return (
    <FormField>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      {children({ id, describedBy })}
      {hint !== undefined && problem === null && (
        <FieldDescription id={hintId}>{hint}</FieldDescription>
      )}
      {problem !== null && <FieldError id={problemId}>{problem}</FieldError>}
    </FormField>
  );
};
