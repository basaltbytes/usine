import { canonicalLabelName } from "@usine/core/label";
import type { DeclaredLabel } from "@usine/config/label";
import { Option } from "effect";
import { LabelBadge } from "~/components/label-badge";
import { Checkbox } from "~/components/ui/checkbox";
import { Label } from "~/components/ui/label";
import {
  arrayValue,
  stringValue,
  withField,
  type FormFieldsProps,
} from "~/features/configuration/lib/forms";
import { objectValue } from "~/lib/configuration/json";
import { loopFormCopy } from "~/features/configuration/strings";

const sameLabel = (left: string, right: string) =>
  canonicalLabelName(left) === canonicalLabelName(right);

type TriggerLabelFieldsProps = FormFieldsProps & {
  /** The labels that the loop's project declares. */
  readonly labels: ReadonlyArray<DeclaredLabel>;
};

/** Edits an issue or pull request trigger's `label` and `without` lists from the declared labels. */
export const TriggerLabelFields = ({
  value,
  onChange,
  problems,
  labels,
}: TriggerLabelFieldsProps) => {
  const trigger = objectValue(value.trigger);
  const selected = (key: "label" | "without") => arrayValue(trigger[key]).map(stringValue);
  const toggle = (key: "label" | "without", name: string, checked: boolean) => {
    const remaining = selected(key).filter((entry) => !sameLabel(entry, name));
    const next = checked ? [...remaining, name] : remaining;
    onChange(withField(value, `trigger.${key}`, next.length === 0 ? undefined : next));
  };
  return (
    <div className="space-y-3">
      <div className="grid gap-4 sm:grid-cols-2">
        {[
          { key: "label" as const, legend: loopFormCopy.triggerLabels },
          { key: "without" as const, legend: loopFormCopy.triggerWithout },
        ].map(({ key, legend }) => {
          const chosen = selected(key);
          const undeclared = chosen.filter(
            (name) => !labels.some((label) => sameLabel(label.name, name)),
          );
          return (
            <fieldset className="min-w-0 space-y-2" key={key}>
              <legend className="mb-2 font-medium">{legend}</legend>
              <div className="flex flex-wrap gap-3">
                {labels.map((label) => (
                  <Label key={label.name} className="min-w-0">
                    <Checkbox
                      checked={chosen.some((name) => sameLabel(name, label.name))}
                      onCheckedChange={(checked) => toggle(key, label.name, checked === true)}
                    />
                    <LabelBadge
                      name={label.name}
                      label={{
                        name: label.name,
                        color: Option.getOrNull(label.color),
                        description: Option.getOrNull(label.description),
                      }}
                      className="max-w-full whitespace-normal wrap-anywhere"
                    />
                  </Label>
                ))}
                {undeclared.map((name) => (
                  <Label key={name}>
                    <Checkbox checked onCheckedChange={() => toggle(key, name, false)} />
                    <LabelBadge name={name} label={undefined} />
                  </Label>
                ))}
              </div>
              {problems
                .filter((problem) => problem.path[0] === "trigger" && problem.path[1] === key)
                .map((problem, index) => (
                  <p key={index} role="alert" className="text-destructive">
                    {problem.message}
                  </p>
                ))}
            </fieldset>
          );
        })}
      </div>
      <p className="text-xs text-muted-foreground">
        {labels.length === 0 ? loopFormCopy.noDeclaredLabels : loopFormCopy.triggerLabelsHint}
      </p>
    </div>
  );
};
