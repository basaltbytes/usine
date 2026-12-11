import { useQuery } from "@tanstack/react-query";
import type { PluginJsonSchemaView } from "@usine/api/configuration";
import { ConfigurationInvalidRefusal, OperatorHttpError } from "@usine/api/operator";
import type { PluginName } from "@usine/core/plugin";
import type { ConfigurationRevisionNumber } from "@usine/core/configuration";
import { Schema } from "effect";
import { useId, useState } from "react";
import { CommandButton } from "~/components/command-palette/button";
import { ErrorAlert } from "~/components/error-alert";
import { Checkbox } from "~/components/ui/checkbox";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { WriteFailure } from "~/features/configuration/components/editor/failure";
import { FormField } from "~/features/configuration/components/forms/fields";
import { entityKey } from "~/features/configuration/lib/entities";
import { sameJson } from "~/features/configuration/lib/flow/save";
import {
  pluginSettingFields,
  type PluginSettingField,
} from "~/features/configuration/lib/plugin-settings";
import { fieldValue, withField, type FormProblem } from "~/features/configuration/lib/forms";
import {
  configurationHeadQuery,
  entityQuery,
  newConfigurationSaveId,
  useConfigurationWrite,
} from "~/features/configuration/queries";
import { editorCopy } from "~/features/configuration/strings";
import { pluginCopy } from "./strings";
import { useInstanceCan } from "~/lib/permissions";

type SettingFieldProps = {
  readonly field: PluginSettingField;
  readonly value: Schema.JsonObject;
  readonly onChange: (value: Schema.JsonObject) => void;
  readonly problems: readonly FormProblem[];
};

/** Renders one setting: a checkbox for a boolean, and a text, number, or choice field otherwise. */
const SettingField = ({ field, value, onChange, problems }: SettingFieldProps) => {
  const id = useId();
  if (field.kind === "boolean")
    return (
      <div className="flex flex-col gap-1">
        <Label>
          <Checkbox
            checked={fieldValue(value, field.key) === true}
            aria-describedby={field.description === undefined ? undefined : `${id}-help`}
            onCheckedChange={(checked) => onChange(withField(value, field.key, checked))}
          />
          {field.label}
        </Label>
        {field.description !== undefined && (
          <p id={`${id}-help`} className="text-xs text-muted-foreground">
            {field.description}
          </p>
        )}
      </div>
    );
  return (
    <FormField
      value={value}
      onChange={onChange}
      problems={problems}
      path={field.key}
      label={field.label}
      optional={!field.required}
      {...(field.description === undefined ? {} : { description: field.description })}
      {...(field.kind === "number" ? { kind: "number" } : {})}
      {...(field.kind === "choice" ? { options: field.options } : {})}
    />
  );
};

type SettingsFormProps = {
  readonly plugin: PluginName;
  readonly schema: PluginJsonSchemaView;
  /** The plugin's entry, with its settings beside `package` and `secrets`. */
  readonly initial: Schema.JsonObject;
  /** The revision that `initial` is at. */
  readonly number: ConfigurationRevisionNumber;
  readonly canEdit: boolean;
  /** Whether the instance has no entry for the plugin yet, so a save adds one. */
  readonly creates: boolean;
  /** Whether the last save of the page stored the settings that the form starts from. */
  readonly saved: boolean;
  readonly onSaved: (saved: boolean) => void;
};

const SettingsForm = ({
  plugin,
  schema,
  initial,
  number,
  canEdit,
  creates,
  saved,
  onSaved,
}: SettingsFormProps) => {
  const key = entityKey("plugin", plugin);
  const { fields, other } = pluginSettingFields(schema);
  const [value, setValue] = useState(initial);
  const [message, setMessage] = useState("");
  const write = useConfigurationWrite();
  const changed = !sameJson(value, initial);
  const problems = Schema.is(ConfigurationInvalidRefusal)(write.error)
    ? write.error.problems.filter((problem) => problem.entity.key === key.key)
    : [];
  const change = (next: Schema.JsonObject) => {
    setValue(next);
    onSaved(false);
    if (write.isError) write.reset();
  };
  if (fields.length === 0 && other.length === 0)
    return <p className="text-muted-foreground">{pluginCopy.noSettings}</p>;
  return (
    <form
      className="flex w-full min-w-0 max-w-3xl flex-col gap-5"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        if (write.isPending || !changed) return;
        write.mutate(
          {
            action: "save",
            key,
            payload: { value, expected: number, message, save: newConfigurationSaveId() },
          },
          { onSuccess: () => onSaved(true) },
        );
      }}
    >
      {creates && <p className="text-muted-foreground">{pluginCopy.createdOnSave}</p>}
      <fieldset disabled={!canEdit || write.isPending} className="min-w-0">
        <div className="grid min-w-0 gap-x-8 gap-y-5 sm:grid-cols-2">
          {fields.map((field) => (
            <SettingField
              key={field.key}
              field={field}
              value={value}
              onChange={change}
              problems={problems}
            />
          ))}
        </div>
      </fieldset>
      {other.length > 0 && (
        <p className="text-muted-foreground">{pluginCopy.otherSettings(other)}</p>
      )}
      {canEdit && fields.length > 0 && (
        <>
          <Label className="flex flex-col items-start">
            {pluginCopy.message}
            <Input
              value={message}
              disabled={write.isPending}
              onChange={(event) => setMessage(event.target.value)}
            />
          </Label>
          {write.isError && <WriteFailure error={write.error} />}
          <div className="flex flex-wrap items-center gap-2">
            <CommandButton
              command={pluginCopy.save}
              type="submit"
              disabled={write.isPending || !changed}
            >
              {write.isPending ? pluginCopy.saving : pluginCopy.save}
            </CommandButton>
            <CommandButton
              command={pluginCopy.discard}
              type="button"
              variant="ghost"
              disabled={write.isPending || !changed}
              onClick={() => {
                write.reset();
                setValue(initial);
              }}
            >
              {pluginCopy.discard}
            </CommandButton>
            {saved && !changed && <span role="status">{pluginCopy.saved}</span>}
          </div>
        </>
      )}
    </form>
  );
};

const isObject = Schema.is(Schema.JsonObject);

type PluginSettingsProps = {
  readonly plugin: PluginName;
  readonly schema: PluginJsonSchemaView;
};

/**
 * Edits a plugin's settings in fields that its settings schema describes, and saves them as its
 * `plugin` entity. A plugin with no entry in `usine.yaml` starts from no settings.
 */
export const PluginSettings = ({ plugin, schema }: PluginSettingsProps) => {
  const can = useInstanceCan();
  const [saved, setSaved] = useState(false);
  const entity = useQuery({ ...entityQuery(entityKey("plugin", plugin)), retry: false });
  const missing =
    entity.isError &&
    Schema.is(OperatorHttpError)(entity.error) &&
    entity.error.error === "ConfigurationNotFound";
  const head = useQuery({ ...configurationHeadQuery(), enabled: missing });
  if (entity.isError && !missing) return <ErrorAlert message={entity.error.message} />;
  if (head.isError) return <ErrorAlert message={head.error.message} />;
  const base = missing
    ? head.data === undefined
      ? undefined
      : { value: {}, number: head.data.number, canEdit: can.createEntity.plugin.allowed }
    : entity.data === undefined
      ? undefined
      : {
          value: isObject(entity.data.value) ? entity.data.value : {},
          number: entity.data.number,
          canEdit: entity.data.can.replaceConfigurationEntity.allowed,
        };
  if (base === undefined) return <p role="status">{editorCopy.loading}</p>;
  return (
    <SettingsForm
      // A new revision starts the form again from the stored entry.
      key={base.number}
      plugin={plugin}
      schema={schema}
      initial={base.value}
      number={base.number}
      canEdit={base.canEdit}
      creates={missing}
      saved={saved}
      onSaved={setSaved}
    />
  );
};
