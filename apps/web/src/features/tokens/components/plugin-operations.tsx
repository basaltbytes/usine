import { useQuery } from "@tanstack/react-query";
import { useId } from "react";
import { ErrorAlert } from "~/components/error-alert";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { Label } from "~/components/ui/label";
import { pluginOperationsQuery } from "~/features/tokens/queries";
import { scopeCopy, unloadedOperation } from "~/features/tokens/strings";
import { rejectionMessage } from "~/lib/api";
import { tryAgain } from "~/lib/strings";

type PluginOperationChoicesProps = {
  /** The names of the operations that the token lists. */
  readonly selected: ReadonlyArray<string>;
  readonly onChange: (selected: ReadonlyArray<string>) => void;
};

/**
 * One checkbox per operation of the loaded plugins, labelled with its label and name. A listed
 * name that no loaded plugin declares stays listed, and checked, until it is unchecked. A failed
 * read shows its error with a button that reads the operations again, and the listed names
 * without saying whether a plugin declares them.
 */
export const PluginOperationChoices = ({ selected, onChange }: PluginOperationChoicesProps) => {
  const operations = useQuery(pluginOperationsQuery());
  const loaded = operations.data;
  const data = loaded ?? [];
  const hintId = useId();
  const unloaded = selected.filter((name) => !data.some((operation) => operation.name === name));
  const toggle = (name: string, checked: boolean) =>
    onChange(checked ? [...selected, name] : selected.filter((entry) => entry !== name));
  return (
    <fieldset className="space-y-2" aria-describedby={hintId}>
      <legend>{scopeCopy.pluginOperations}</legend>
      <p id={hintId} className="text-xs text-muted-foreground">
        {loaded?.length === 0 ? scopeCopy.noPluginOperations : scopeCopy.pluginOperationsHint}
      </p>
      {operations.isError && (
        <div className="space-y-2">
          <ErrorAlert
            title={scopeCopy.pluginOperationsUnread}
            message={rejectionMessage(operations.error)}
          />
          <Button
            variant="outline"
            size="sm"
            disabled={operations.isFetching}
            onClick={() => void operations.refetch()}
          >
            {tryAgain}
          </Button>
        </div>
      )}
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
          <span className="font-mono">{name}</span>
          {loaded !== undefined && <> · {unloadedOperation}</>}
        </Label>
      ))}
    </fieldset>
  );
};

/**
 * Returns a listed operation as the tokens page shows it: its label and name, or its name alone
 * while the operations aren't read.
 */
export const usePluginOperationLabel = () => {
  const { data } = useQuery(pluginOperationsQuery());
  return (name: string) => {
    // Until the operations are read, nothing says whether a plugin declares the name.
    if (data === undefined) return name;
    const operation = data.find((candidate) => candidate.name === name);
    return operation === undefined
      ? `${name} (${unloadedOperation})`
      : `${operation.label} (${name})`;
  };
};
