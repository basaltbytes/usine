import {
  type SupervisorDraft,
  SupervisorFields,
  type SupervisorProblem,
  supervisorProblems,
} from "~/components/configuration/supervisor-fields";
import { Checkbox } from "~/components/ui/checkbox";
import { Label } from "~/components/ui/label";
import { withBrain } from "~/lib/configuration/brain";
import { brainOf, SUPERVISOR } from "~/features/configuration/lib/brain";
import { type FormFieldsProps, fieldValue, withField } from "~/features/configuration/lib/forms";
import { objectValue } from "~/lib/configuration/json";
import { settingsFormFields } from "~/features/configuration/lib/settings-form";
import { formCopy, settingsExtraCopy } from "~/features/configuration/strings";
import { supervisorFieldsCopy } from "~/lib/configuration/strings";
import { Fields, FormField } from "./fields";

/**
 * Returns the problems to show under the fields of `brain`. An empty harness or model has none
 * until a save is refused for it, and then asks for a choice.
 */
const shownProblems = (
  brain: SupervisorDraft,
  { problems, refused = [] }: Pick<FormFieldsProps, "problems" | "refused">,
): ReadonlyArray<SupervisorProblem> => {
  const unchosen = (["harness", "model"] as const).filter((field) => brain[field] === "");
  const isUnchosen = ({ field }: SupervisorProblem) => unchosen.some((empty) => empty === field);
  const refusedFields = supervisorProblems(refused).map(({ field }) => field);
  return [
    ...supervisorProblems(problems).filter((problem) => !isUnchosen(problem)),
    ...unchosen
      .filter((field) => refusedFields.includes(field))
      .map((field) => ({ field, message: supervisorFieldsCopy.choose[field] })),
  ];
};

export const SettingsFields = (fields: FormFieldsProps) => {
  const supervisor = fieldValue(fields.value, SUPERVISOR);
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
          checked={supervisor !== undefined}
          onCheckedChange={(checked) =>
            fields.onChange(
              withField(fields.value, SUPERVISOR, checked ? { harness: "", model: "" } : undefined),
            )
          }
        />
        {settingsExtraCopy.supervisor}
      </Label>
      {supervisor !== undefined && (
        <SupervisorFields
          value={brainOf(supervisor)}
          onChange={(next) =>
            fields.onChange(
              withField(fields.value, SUPERVISOR, withBrain(objectValue(supervisor), next)),
            )
          }
          problems={shownProblems(brainOf(supervisor), fields)}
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
