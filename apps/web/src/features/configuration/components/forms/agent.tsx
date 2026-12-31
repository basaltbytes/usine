import { useQuery } from "@tanstack/react-query";
import { type BrainDraft, defaultEffort, suggestedModels } from "@usine/core/agent/model-catalog";
import type { Schema } from "effect";
import { useId, useState } from "react";
import { EffortSelect } from "~/components/configuration/effort-select";
import { LabeledField } from "~/components/configuration/labeled-field";
import { Button } from "~/components/ui/button";
import { ErrorAlert } from "~/components/error-alert";
import { Markdown } from "~/components/markdown";
import { type FormFieldsProps, stringValue, withField } from "~/features/configuration/lib/forms";
import { capabilitiesQuery } from "~/lib/configuration/capabilities";
import { useModelCatalog } from "~/lib/configuration/model-catalog";
import { formCopy, workerTargetsCopy } from "~/features/configuration/strings";
import { configurationQuery } from "~/lib/configuration/queries";
import { Fields, FormField } from "./fields";
import { WorkersField } from "./workers-field";
import { harnessChoices } from "~/components/configuration/harness-choices";

const brainOf = (value: Schema.JsonObject): BrainDraft => ({
  harness: stringValue(value.harness),
  model: stringValue(value.model),
  effort: stringValue(value.effort),
});

export const AgentFields = (fields: FormFieldsProps) => {
  const catalog = useModelCatalog();
  // An agent that exists has an effort that a member chose.
  const [effortSet, setEffortSet] = useState(fields.fresh !== true);
  const effort = useId();
  const brain = brainOf(fields.value);
  const capabilities = useQuery(capabilitiesQuery());
  const configuration = useQuery(configurationQuery());
  const [preview, setPreview] = useState(false);
  const listed = suggestedModels(catalog, brain.harness);
  const configured = new Set(
    configuration.data?.agents
      .filter(({ harness }) => harness === brain.harness)
      .map(({ model }) => model),
  );
  const models = [
    ...listed,
    ...[...configured]
      .filter((model) => !listed.some(({ id }) => id === model))
      .map((model) => ({ id: model })),
  ];
  const effortErrors = fields.problems.filter(({ path }) => path.join(".") === "effort");
  return (
    <div className="flex min-w-0 flex-col gap-4">
      {capabilities.isPending && <p role="status">{formCopy.loading}</p>}
      {capabilities.isError && <ErrorAlert message={capabilities.error.message} />}
      <Fields
        {...fields}
        onChange={(next) =>
          fields.onChange(
            effortSet ? next : withField(next, "effort", defaultEffort(catalog, brainOf(next))),
          )
        }
        definitions={[
          { path: "name", label: formCopy.name, readOnly: true, description: formCopy.identity },
          {
            path: "harness",
            label: formCopy.harness,
            labeledOptions: harnessChoices(capabilities.data?.harnessDetails),
          },
          {
            path: "model",
            label: formCopy.model,
            suggestions: models,
            description: formCopy.modelHint,
          },
        ]}
      >
        <LabeledField
          id={effort}
          label={formCopy.effort}
          errors={effortErrors.map(({ message }) => message)}
        >
          <EffortSelect
            id={effort}
            brain={brain}
            aria-invalid={effortErrors.length > 0}
            aria-describedby={`${effort}-help`}
            onChange={(next) => {
              setEffortSet(true);
              fields.onChange(withField(fields.value, "effort", next));
            }}
          />
        </LabeledField>
      </Fields>
      <WorkersField
        {...fields}
        workers={configuration.data?.workers.map(({ name }) => name) ?? []}
        hint={workerTargetsCopy.agentHint}
      />
      <FormField {...fields} path="persona" label={formCopy.persona} kind="textarea" />
      <Button
        type="button"
        variant="outline"
        className="self-start"
        onClick={() => setPreview(!preview)}
        aria-expanded={preview}
      >
        {preview ? formCopy.hidePreview : formCopy.preview}
      </Button>
      {preview && (
        <div className="min-w-0 wrap-anywhere">
          <Markdown>{stringValue(fields.value.persona)}</Markdown>
        </div>
      )}
    </div>
  );
};
