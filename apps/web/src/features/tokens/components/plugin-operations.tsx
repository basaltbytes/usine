import { useQuery } from "@tanstack/react-query";
import { useId } from "react";
import { Checkbox } from "~/components/ui/checkbox";
import { Label } from "~/components/ui/label";
import { pluginOperationsQuery } from "~/features/tokens/queries";
import { scopeCopy, unloadedOperation } from "~/features/tokens/strings";

type PluginOperationChoicesProps = {
  /** The names of the operations that the token lists. */
  readonly selected: ReadonlyArray<string>;
  readonly onChange: (selected: ReadonlyArray<string>) => void;
};

/**
 * One checkbox per operation of the loaded plugins, labelled with its label and name. A listed
 * name that no loaded plugin declares stays listed, and checked, until it is unchecked.
 */
export const PluginOperationChoices = ({ selected, onChange }: PluginOperationChoicesProps) => {
  const { data = [] } = useQuery(pluginOperationsQuery());
  const hintId = useId();
  const unloaded = selected.filter((name) => !data.some((operation) => operation.name === name));
  const toggle = (name: string, checked: boolean) =>
    onChange(checked ? [...selected, name] : selected.filter((entry) => entry !== name));
  return (
    <fieldset className="space-y-2" aria-describedby={hintId}>
      <legend>{scopeCopy.pluginOperations}</legend>
      <p id={hintId} className="text-xs text-muted-foreground">
        {data.length === 0 ? scopeCopy.noPluginOperations : scopeCopy.pluginOperationsHint}
      </p>
      {data.map((operation) => (
        <Label key={operation.name} className="flex">
          <Checkbox
            checked={selected.includes(operation.name)}
            onCheckedChange={(checked) => toggle(operation.name, checked)}
          />
          {operation.label} · <span className="font-mono">{operation.name}</span>
        </Label>
      ))}
      {unloaded.map((name) => (
        <Label key={name} className="flex">
          <Checkbox checked onCheckedChange={(checked) => toggle(name, checked)} />
          <span className="font-mono">{name}</span> · {unloadedOperation}
        </Label>
      ))}
    </fieldset>
  );
};

/** Returns a listed operation as the tokens page shows it: its label and name. */
export const usePluginOperationLabel = () => {
  const { data = [] } = useQuery(pluginOperationsQuery());
  return (name: string) => {
    const operation = data.find((candidate) => candidate.name === name);
    return operation === undefined
      ? `${name} (${unloadedOperation})`
      : `${operation.label} (${name})`;
  };
};
