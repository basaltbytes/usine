import { useState } from "react";
import { SupervisorFields, supervisorProblems } from "~/components/configuration/supervisor-fields";
import { Checkbox } from "~/components/ui/checkbox";
import { Label } from "~/components/ui/label";
import {
  type FormFieldsProps,
  fieldValue,
  stringValue,
  withField,
} from "~/features/configuration/lib/forms";
import { settingsFormFields } from "~/features/configuration/lib/settings-form";
import { formCopy, settingsExtraCopy } from "~/features/configuration/strings";
import { Fields, FormField } from "./fields";

export const SettingsFields = (fields: FormFieldsProps) => {
  /** Whether the member turned the supervisor on in this form. */
  const [supervisorAdded, setSupervisorAdded] = useState(false);
  return (
    <div className="flex flex-col gap-4">
      <Fields
        {...fields}
        definitions={settingsFormFields.map((field) => ({
          ...field,
          optional: field.path === "operator",
        }))}
      />
      <Label>
        <Checkbox
          checked={fieldValue(fields.value, "settings.allow_usage_credits") === true}
          onCheckedChange={(checked) =>
            fields.onChange(
              withField(fields.value, "settings.allow_usage_credits", checked ? true : undefined),
            )
          }
        />
        {settingsExtraCopy.usageCredits}
      </Label>
      <Label>
        <Checkbox
          checked={fieldValue(fields.value, "settings.supervisor") !== undefined}
          onCheckedChange={(checked) => {
            setSupervisorAdded(checked);
            fields.onChange(
              withField(
                fields.value,
                "settings.supervisor",
                checked ? { harness: "", model: "", effort: "medium" } : undefined,
              ),
            );
          }}
        />
        {settingsExtraCopy.supervisor}
      </Label>
      {fieldValue(fields.value, "settings.supervisor") !== undefined && (
        <SupervisorFields
          value={{
            harness: stringValue(fieldValue(fields.value, "settings.supervisor.harness")),
            model: stringValue(fieldValue(fields.value, "settings.supervisor.model")),
            effort: stringValue(fieldValue(fields.value, "settings.supervisor.effort")),
          }}
          onChange={(next) => fields.onChange(withField(fields.value, "settings.supervisor", next))}
          problems={supervisorProblems(fields.problems)}
          fresh={supervisorAdded}
        />
      )}
      <FormField
        {...fields}
        path="settings.supervisor_persona"
        label={settingsExtraCopy.supervisorPersona}
        description={settingsExtraCopy.supervisorPersonaHint}
        kind="textarea"
        optional
      />
      <Label>
        <Checkbox
          checked={fields.value.tracing !== undefined}
          onCheckedChange={(checked) =>
            fields.onChange(
              withField(
                fields.value,
                "tracing",
                checked ? { otlp_url: "", service_name: "usine" } : undefined,
              ),
            )
          }
        />
        {settingsExtraCopy.tracing}
      </Label>
      {fields.value.tracing !== undefined && (
        <Fields
          {...fields}
          definitions={[
            {
              path: "tracing.otlp_url",
              label: settingsExtraCopy.otlp,
              description: settingsExtraCopy.otlpHint,
            },
            {
              path: "tracing.service_name",
              label: settingsExtraCopy.service,
              description: settingsExtraCopy.serviceHint,
            },
          ]}
        />
      )}
      <p className="text-xs text-muted-foreground">{formCopy.restartSettings}</p>
      <p className="text-xs text-muted-foreground">{settingsExtraCopy.githubPlugin}</p>
    </div>
  );
};
