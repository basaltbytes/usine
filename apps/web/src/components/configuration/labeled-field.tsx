import type { ReactNode } from "react";
import { Label } from "~/components/ui/label";

type LabeledFieldProps = {
  /** The ID of the control that the label names; its help is `<id>-help`. */
  readonly id: string;
  readonly label: string;
  readonly description?: string | undefined;
  readonly errors: ReadonlyArray<string>;
  /** The control, and anything that goes with it, such as its datalist. */
  readonly children: ReactNode;
};

/** A form control with its label above it, and its description and problems under it. */
export const LabeledField = ({ id, label, description, errors, children }: LabeledFieldProps) => (
  <div className="flex min-w-0 flex-col gap-2">
    <Label htmlFor={id}>{label}</Label>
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
