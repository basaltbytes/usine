import { useQuery } from "@tanstack/react-query";
import { Checkbox } from "~/components/ui/checkbox";
import { Label } from "~/components/ui/label";
import { NativeSelect } from "~/components/ui/native-select";
import {
  fieldValue,
  stringValue,
  withField,
  type FormFieldsProps,
} from "~/features/configuration/lib/forms";
import { ruleCopy } from "~/lib/configuration/strings";
import { configurationQuery } from "~/lib/configuration/queries";
import { Fields } from "./fields";
import { ListField } from "./list-field";

export const RuleFields = (fields: FormFieldsProps) => {
  const configuration = useQuery(configurationQuery());
  const { value, onChange } = fields;
  const selectorChange: FormFieldsProps["onChange"] = (next) =>
    onChange(
      fieldValue(next, "selector.repos") === undefined &&
        fieldValue(next, "selector.tags") === undefined
        ? withField(next, "selector", undefined)
        : next,
    );
  return (
    <div className="flex flex-col gap-4">
      <Label>
        <Checkbox
          checked={value.paused !== false}
          onCheckedChange={(paused) => onChange({ ...value, paused: paused === true })}
        />
        {ruleCopy.paused}
      </Label>
      <Label>
        {ruleCopy.scope}
        <NativeSelect
          value={stringValue(fieldValue(value, "scope.project"))}
          onChange={(event) => {
            const project = event.target.value;
            onChange({
              ...value,
              scope: project === "" ? { _tag: "Instance" } : { _tag: "Project", project },
            });
          }}
        >
          <option value="">{ruleCopy.instance}</option>
          {configuration.data?.projects.map((project) => (
            <option key={project.id} value={project.id}>
              {project.name}
            </option>
          ))}
        </NativeSelect>
      </Label>
      <Fields
        {...fields}
        definitions={[
          { path: "trigger.on", label: ruleCopy.stream },
          { path: "trigger.if", label: ruleCopy.condition },
          { path: "instruction", label: ruleCopy.instruction, kind: "textarea" },
          { path: "max_cycles", label: ruleCopy.cycles, kind: "number" },
        ]}
      />
      <ListField
        {...fields}
        onChange={selectorChange}
        path="selector.repos"
        label={ruleCopy.repos}
        optional
      />
      <ListField
        {...fields}
        onChange={selectorChange}
        path="selector.tags"
        label={ruleCopy.tags}
        optional
      />
    </div>
  );
};
