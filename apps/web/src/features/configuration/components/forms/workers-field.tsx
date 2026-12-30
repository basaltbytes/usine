import { Checkbox } from "~/components/ui/checkbox";
import { Label } from "~/components/ui/label";
import {
  arrayValue,
  stringValue,
  withField,
  type FormFieldsProps,
} from "~/features/configuration/lib/forms";
import { workerTargetsCopy } from "~/features/configuration/strings";

type WorkersFieldProps = FormFieldsProps & {
  readonly workers: readonly string[];
  readonly hint: string;
};

export const WorkersField = ({ value, onChange, problems, workers, hint }: WorkersFieldProps) => {
  const selected = arrayValue(value.workers).map(stringValue).filter(Boolean);
  const choices = [...new Set([...workers, ...selected])];
  if (choices.length === 0) return null;
  const toggle = (worker: string, checked: boolean) => {
    const remaining = selected.filter((entry) => entry !== worker);
    const next = checked ? [...remaining, worker] : remaining;
    onChange(withField(value, "workers", next.length === 0 ? undefined : next));
  };
  const errors = problems.filter((problem) => problem.path[0] === "workers");
  return (
    <div className="space-y-2">
      <fieldset className="space-y-2">
        <legend className="font-medium">{workerTargetsCopy.label}</legend>
        <p className="text-xs text-muted-foreground">{hint}</p>
        {choices.map((worker) => (
          <Label key={worker} className="flex items-center">
            <Checkbox
              checked={selected.includes(worker)}
              onCheckedChange={(checked) => toggle(worker, checked)}
            />
            <span className="font-mono text-xs">{worker}</span>
          </Label>
        ))}
      </fieldset>
      {errors.map((problem, index) => (
        <p key={index} role="alert" className="text-destructive">
          {problem.message}
        </p>
      ))}
    </div>
  );
};
