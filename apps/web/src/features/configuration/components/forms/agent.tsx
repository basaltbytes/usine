import { useQuery } from "@tanstack/react-query";
import { suggestedModels, withHarness } from "@usine/core/agent/model-catalog";
import { useId, useState } from "react";
import { EffortSelect } from "~/components/configuration/effort-select";
import { LabeledField } from "~/components/configuration/labeled-field";
import { ValueSelect } from "~/components/configuration/value-select";
import { Button } from "~/components/ui/button";
import { ErrorAlert } from "~/components/error-alert";
import { Markdown } from "~/components/markdown";
import { brainOf } from "~/features/configuration/lib/brain";
import { type FormFieldsProps, stringValue, withField } from "~/features/configuration/lib/forms";
import { capabilitiesQuery } from "~/lib/configuration/capabilities";
import {
  uniqueSuggestions,
  useModelCatalog,
  useSettledCatalog,
} from "~/lib/configuration/model-catalog";
import { formCopy, workerTargetsCopy } from "~/features/configuration/strings";
import { configurationQuery } from "~/lib/configuration/queries";
import { modelSelectCopy } from "~/lib/configuration/strings";
import { Fields, FormField } from "./fields";
import { WorkersField } from "./workers-field";
import { harnessChoices } from "~/components/configuration/harness-choices";

export const AgentFields = (fields: FormFieldsProps) => {
  const catalog = useModelCatalog();
  const loadingCatalog = useSettledCatalog() === undefined;
  const model = useId();
  const effort = useId();
  const brain = brainOf(fields.value);
  const capabilities = useQuery(capabilitiesQuery());
  const configuration = useQuery(configurationQuery());
  const [preview, setPreview] = useState(false);
  const agents = configuration.data?.agents ?? [];
  const configured = agents.filter(({ harness }) => harness === brain.harness);
  const models = uniqueSuggestions([
    ...suggestedModels(catalog, brain.harness),
    ...configured.map((agent) => ({ id: agent.model, label: agent.model })),
  ]);
  const modelErrors = fields.problems.filter(({ path }) => path.join(".") === "model");
  const effortErrors = fields.problems.filter(({ path }) => path.join(".") === "effort");
  return (
    <div className="flex min-w-0 flex-col gap-4">
      {capabilities.isPending && <p role="status">{formCopy.loading}</p>}
      {capabilities.isError && <ErrorAlert message={capabilities.error.message} />}
      <Fields
        {...fields}
        definitions={[
          { path: "name", label: formCopy.name, readOnly: true, description: formCopy.identity },
        ]}
      >
        <FormField
          {...fields}
          path="harness"
          label={formCopy.harness}
          labeledOptions={harnessChoices(capabilities.data?.harnessDetails)}
          // The catalog decides whether the model stays.
          readOnly={loadingCatalog}
          onChange={(next) => {
            const { model } = withHarness(catalog, brain, brainOf(next).harness);
            fields.onChange(withField(next, "model", model));
          }}
        />
        <LabeledField
          id={model}
          label={formCopy.model}
          errors={modelErrors.map(({ message }) => message)}
        >
          <ValueSelect
            id={model}
            choices={models}
            value={brain.model}
            search={modelSelectCopy.search}
            aria-invalid={modelErrors.length > 0}
            aria-describedby={`${model}-help`}
            onChange={(next) => fields.onChange(withField(fields.value, "model", next))}
          />
        </LabeledField>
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
            onChange={(next) =>
              fields.onChange(withField(fields.value, "effort", next), "explicit")
            }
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
