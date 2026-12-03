import type { ReactNode } from "react";
import { Label } from "~/components/ui/label";

type LabeledFieldProps = {
  /** The ID of the control that the label names; its help is `<id>-help`. */
  readonly id: string;
  readonly label: string;
  readonly description?: string | undefined;
  /** Goes after the label, such as an info hint. */
  readonly hint?: ReactNode;
  readonly errors: ReadonlyArray<string>;
  /** The control, and anything that goes with it, such as its datalist. */
  readonly children: ReactNode;
};

/** A form control with its label above it, and its description and problems under it. */
export const LabeledField = ({
  id,
  label,
  description,
  hint,
  errors,
  children,
}: LabeledFieldProps) => (
  <div className="flex min-w-0 flex-col gap-2">
    <div className="flex items-center gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      {/* The hint is taller than the label; the margin keeps the row at the label's height. */}
      {hint !== undefined && <span className="-my-1 inline-flex">{hint}</span>}
    </div>
    {children}
    <div id={`${id}-help`} className="space-y-1 text-xs wrap-anywhere">
      {description !== undefined && <p className="text-muted-foreground">{description}</p>}
      {errors.map((error, index) => (
        <p role="alert" key={index} className="text-destructive">
          {error}
        </p>
      ))}
    </div>
  </div>
);
