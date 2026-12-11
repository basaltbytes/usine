import { useQuery } from "@tanstack/react-query";
import type { ConfigurationRevisionNumber } from "@usine/core/configuration";
import type { PluginName } from "@usine/core/plugin";
import { ErrorAlert } from "~/components/error-alert";
import { ConfigurationEditorForm } from "~/features/configuration/components/editor/form";
import { entityKey } from "~/features/configuration/lib/entities";
import { entityTemplateQuery } from "~/features/configuration/queries";
import { editorCopy } from "~/features/configuration/strings";

type NewPluginEntryProps = {
  readonly plugin: PluginName;
  /** The revision at which the instance has no entry for the plugin. */
  readonly number: ConfigurationRevisionNumber;
  readonly close: () => void;
};

/** Edits a new entry for a plugin as text, from the server's template of a `plugin` entity. */
export const NewPluginEntry = ({ plugin, number, close }: NewPluginEntryProps) => {
  const key = entityKey("plugin", plugin);
  const template = useQuery(entityTemplateQuery(key));
  if (template.isError) return <ErrorAlert message={template.error.message} />;
  if (template.data === undefined) return <p role="status">{editorCopy.loading}</p>;
  return (
    <ConfigurationEditorForm
      entity={key}
      initial={{ value: template.data.value, text: template.data.text, number }}
      onSaved={close}
      cancel={close}
    />
  );
};
