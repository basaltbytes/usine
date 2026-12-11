import type { PluginView } from "@usine/api/configuration";
import { refusal } from "@usine/core/can";
import { CommandButton } from "~/components/command-palette/button";
import { Spinner } from "~/components/ui/spinner";
import { usePluginPreflight } from "~/features/configuration/queries";
import { pluginCopy } from "~/features/configuration/strings";
import { rejectionMessage } from "~/lib/api";
import { PluginPreflightState } from "./status";

type PluginPreflightProps = { readonly plugin: PluginView };

/** Runs a plugin's preflight on demand, and shows the last one with its findings. */
export const PluginPreflight = ({ plugin }: PluginPreflightProps) => {
  const mutation = usePluginPreflight(plugin.name);
  const reason = refusal(plugin.can.runPreflight);
  const reasonId = `plugin-preflight-${plugin.name}-reason`;
  const { preflight } = plugin;
  return (
    <div className="flex flex-col items-start gap-3">
      <div className="flex flex-col items-start gap-1">
        <CommandButton
          command={pluginCopy.preflightCommand(plugin.name)}
          variant="outline"
          size="sm"
          disabled={mutation.isPending || reason !== undefined}
          aria-describedby={reason === undefined ? undefined : reasonId}
          onClick={() => mutation.mutate()}
        >
          {mutation.isPending && <Spinner />}
          {mutation.isPending ? pluginCopy.runningPreflight : pluginCopy.runPreflight}
        </CommandButton>
        {reason !== undefined && (
          <p id={reasonId} className="text-xs text-muted-foreground" role="status">
            {reason}
          </p>
        )}
        {mutation.isError && (
          <p role="alert" className="text-xs text-destructive">
            {rejectionMessage(mutation.error)}
          </p>
        )}
      </div>
      {preflight === null ? (
        <p className="text-muted-foreground">{pluginCopy.noPreflight}</p>
      ) : (
        <>
          <PluginPreflightState preflight={preflight} />
          {preflight.findings.length === 0 ? (
            <p className="text-muted-foreground">{pluginCopy.noFindings}</p>
          ) : (
            <ul className="flex flex-col gap-2">
              {preflight.findings.map((finding) => (
                <li key={finding.code} className="flex flex-col gap-0.5">
                  <span className="font-medium">{finding.title}</span>
                  <span className="text-muted-foreground wrap-anywhere">{finding.message}</span>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
};
