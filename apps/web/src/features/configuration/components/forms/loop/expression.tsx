import { useId, useRef, useState } from "react";
import type { Environment } from "@usine/core/expression";
import { Label } from "~/components/ui/label";
import { Textarea } from "~/components/ui/textarea";
import {
  type FormFieldsProps,
  stringValue,
  fieldValue,
  withField,
} from "~/features/configuration/lib/forms";
import { cn } from "~/lib/utils";
import { completionAt, insertField } from "./completion";
import { PayloadFieldsHint } from "./payload-fields";

type ExpressionFieldProps = FormFieldsProps & {
  readonly path: string;
  readonly label: string;
  /** The CEL environment of the loop's stream, or `undefined` until the streams load. */
  readonly environment: Environment | undefined;
  /** Text before the hint about fields, such as the values the field takes. */
  readonly hint?: string;
  /** One line high, for an expression that is often a number. */
  readonly short?: boolean;
};

/** A CEL expression, with the payload fields of `environment` to insert at the cursor. */
export const ExpressionField = ({
  value,
  onChange,
  problems,
  path,
  label,
  environment,
  hint,
  short = false,
}: ExpressionFieldProps) => {
  const id = useId();
  const textarea = useRef<HTMLTextAreaElement>(null);
  const [cursor, setCursor] = useState(0);
  const [open, setOpen] = useState(false);
  const text = stringValue(fieldValue(value, path));
  const errors = problems.filter((problem) => problem.path.join(".") === path);
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <Label htmlFor={id}>{label}</Label>
      <Textarea
        variant="code"
        id={id}
        ref={textarea}
        value={text}
        rows={short ? 1 : undefined}
        className={cn("[field-sizing:fixed]", short ? "min-h-9" : "min-h-24")}
        aria-invalid={errors.length > 0}
        aria-describedby={`${id}-help`}
        onChange={(event) => {
          setCursor(event.target.selectionStart);
          onChange(withField(value, path, event.target.value));
        }}
        onSelect={(event) => setCursor(event.currentTarget.selectionStart)}
        onKeyDown={(event) => {
          if (event.ctrlKey && event.code === "Space") {
            event.preventDefault();
            setOpen(true);
          }
        }}
      />
      <PayloadFieldsHint
        id={`${id}-help`}
        environment={environment}
        open={open}
        onOpenChange={setOpen}
        prefix={completionAt(text, cursor).prefix}
        editor={textarea}
        lead={hint}
        onChoose={(field) => {
          const next = insertField(text, cursor, field);
          onChange(withField(value, path, next.text));
          setCursor(next.cursor);
          setOpen(false);
          requestAnimationFrame(() =>
            textarea.current?.setSelectionRange(next.cursor, next.cursor),
          );
        }}
      />
      {errors.map((error, index) => (
        <p
          key={index}
          role="alert"
          className="text-xs whitespace-pre-wrap text-destructive wrap-anywhere"
        >
          {error.message}
        </p>
      ))}
    </div>
  );
};
