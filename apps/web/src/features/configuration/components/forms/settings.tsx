import { SupervisorFields, supervisorProblems } from "~/components/configuration/supervisor-fields";
import { Checkbox } from "~/components/ui/checkbox";
import { Label } from "~/components/ui/label";
import {
  type FormFieldsProps,
  fieldValue,
  stringValue,
  withField,
} from "~/features/configuration/lib/forms";
import { formCopy, settingsFormFields, settingsExtraCopy } from "~/features/configuration/strings";
import { Fields } from "./fields";

export const SettingsFields = (fields: FormFieldsProps) => (
  <div className="flex flex-col gap-4">
    <Fields
      {...fields}
      onChange={(next) => {
        const previousMode = fieldValue(fields.value, "webhooks.mode");
        const mode = fieldValue(next, "webhooks.mode");
        fields.onChange(
          previousMode !== mode
            ? withField(
                next,
                "webhooks",
                mode === "endpoint" ? { mode, public_url: "" } : { mode: mode ?? "off" },
              )
            : next,
        );
      }}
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
    {fieldValue(fields.value, "webhooks.mode") === "endpoint" && (
      <Fields
        {...fields}
        definitions={[
          {
            path: "webhooks.public_url",
            label: settingsExtraCopy.publicUrl,
            description: settingsExtraCopy.publicUrlHint,
          },
        ]}
      />
    )}
    <Label>
      <Checkbox
        checked={fieldValue(fields.value, "settings.supervisor") !== undefined}
        onCheckedChange={(checked) =>
          fields.onChange(
            withField(
              fields.value,
              "settings.supervisor",
              checked ? { harness: "", model: "", effort: "medium" } : undefined,
            ),
          )
        }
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
      />
    )}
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
  </div>
);
